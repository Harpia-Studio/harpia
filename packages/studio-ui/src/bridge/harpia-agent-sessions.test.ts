import { describe, expect, it } from 'vitest'
import type { HarpiaTransport } from '@harpia/protocol'
import { HarpiaAgentSessionManager } from './harpia-agent-sessions'
import {
  extractNativeChatWorkflow,
  partitionWorkflowToolBlocks
} from '../shared/native-chat/tools/native-chat-workflow'
import { partitionArtifactToolBlocks } from '../shared/native-chat/tools/native-chat-artifact'
import { normalizeNativeChatTaskList } from '../shared/native-chat/input/task-lists/native-chat-task-list'
import { projectStructuredItemsToNativeChat } from '../shared/agent-session/view/structured-agent-session-projection'
import {
  EMPTY_STRUCTURED_AGENT_SESSION,
  reduceStructuredAgentSession,
  type StructuredAgentSessionState
} from '../shared/agent-session/view/live-read/structured-agent-session-reducer'
import type { AgentSessionSubscribeEvent } from '../shared/agent-session/agent-session-wire'
import type { AgentJournalRenderItem } from '../shared/agent-session/journal/agent-session-journal-types'
import type { NativeChatBlock } from '../shared/native-chat/native-chat-types'

function createFakeTransport() {
  const listeners = new Set<(event: unknown) => void>()
  const calls: Array<{ method: string; params: unknown }> = []
  const transport = {
    async call(method: string, params: unknown) {
      calls.push({ method, params })
      if (method === 'chat.create') {
        return { id: 'backend-sess-1' }
      }
      return { ok: true }
    },
    subscribe(_topic: string, listener: (event: unknown) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  } as unknown as HarpiaTransport

  return {
    transport,
    calls,
    emit(topic: string, payload: Record<string, unknown>) {
      for (const fn of listeners) {
        fn({ topic, payload })
      }
    }
  }
}

describe('HarpiaAgentSessionManager Antigravity workflow integration', () => {
  it('revises workflow journal item in place across start/update/done and preserves conversationId', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)

    const created = await manager.createSession(
      { agent: 'antigravity', workspaceId: 'ws-1' },
      () => 'ws-1'
    )
    const sessionId = String(created.sessionId)
    const statusFrames: Array<Record<string, unknown>> = []
    manager.subscribeStatus((resp) => {
      statusFrames.push(resp.result as Record<string, unknown>)
    })

    await manager.sendTurn({ sessionId, text: 'Run unified plan' })

    // 1. session_init records providerConversationId
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'session_init',
        data: { conversationId: 'agy-conv-99' }
      }
    })

    // 2. workflow_start creates journal item and live background task
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_start',
        data: {
          callId: 'agy-step-152',
          conversationId: 'agy-conv-99',
          stepIndex: 152,
          description: 'Unified Plan',
          state: 'running',
          phases: [
            { name: 'Investigate', status: 'pending', logs: [], agents: [] },
            { name: 'Plan', status: 'pending', logs: [], agents: [] }
          ],
          agents: [],
          logs: [],
          logPath: '/tmp/task-152.log'
        }
      }
    })

    let page = (manager.getHistory(sessionId).page as { items: Array<Record<string, unknown>> })
    const wfItemsAfterStart = page.items.filter(
      (i) => (i.body as Record<string, unknown>).name === 'run_workflow'
    )
    expect(wfItemsAfterStart).toHaveLength(1)
    const wfItemId = wfItemsAfterStart[0].itemId
    expect(wfItemsAfterStart[0].revision).toBe(1)

    // 3. workflow_update revises the SAME item in place
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_update',
        data: {
          callId: 'agy-step-152',
          conversationId: 'agy-conv-99',
          stepIndex: 152,
          description: 'Unified Plan',
          state: 'running',
          currentPhase: 'Investigate',
          phases: [
            {
              name: 'Investigate',
              status: 'running',
              logs: ['starting'],
              agents: [{ id: 'a1', role: 'Investigator 1', agentType: 'self', state: 'done' }]
            },
            { name: 'Plan', status: 'pending', logs: [], agents: [] }
          ],
          agents: [{ id: 'a1', role: 'Investigator 1', agentType: 'self', state: 'done' }],
          logs: ['starting'],
          logPath: '/tmp/task-152.log'
        }
      }
    })

    page = (manager.getHistory(sessionId).page as { items: Array<Record<string, unknown>> })
    const wfAfterUpdate = page.items.find((i) => i.itemId === wfItemId)
    expect(wfAfterUpdate?.revision).toBe(2)

    // 4. workflow_done settles the item and background task
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_done',
        data: {
          callId: 'agy-step-152',
          conversationId: 'agy-conv-99',
          stepIndex: 152,
          description: 'Unified Plan',
          state: 'completed',
          durationSeconds: 14.2,
          phases: [
            { name: 'Investigate', status: 'done', logs: [], agents: [] },
            { name: 'Plan', status: 'done', logs: [], agents: [] }
          ],
          agents: [{ id: 'a1', role: 'Investigator 1', agentType: 'self', state: 'done' }],
          logs: ['starting', 'all done'],
          output: '["ok"]',
          rawOutput: 'Logs:\n- [phase] Investigate\nOutput:\n["ok"]'
        }
      }
    })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'antigravity', kind: 'turn_complete' }
    })

    page = (manager.getHistory(sessionId).page as { items: Array<Record<string, unknown>> })
    const wfAfterDone = page.items.find((i) => i.itemId === wfItemId)
    expect(wfAfterDone?.revision).toBe(3)
    expect((wfAfterDone?.body as Record<string, unknown>).state).toBe('completed')

    // 5. Follow-up turn passes conversationId back to chat.runTurn
    await manager.sendTurn({ sessionId, text: 'Continue' })
    const runTurnCalls = fake.calls.filter((c) => c.method === 'chat.runTurn')
    expect(runTurnCalls).toHaveLength(2)
    expect((runTurnCalls[1].params as Record<string, unknown>).conversationId).toBe('agy-conv-99')

    manager.dispose()
  })

  it('produces fresh immutable JournalItem references so WeakMap projection never serves stale workflow or text revisions', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession(
      { agent: 'antigravity', workspaceId: 'ws-1' },
      () => 'ws-1'
    )
    const sessionId = String(created.sessionId)
    await manager.sendTurn({ sessionId, text: 'Run 4-stage demo' })

    const projectCurrent = () => {
      const page = manager.getHistory(sessionId).page as { items: AgentJournalRenderItem[] }
      return projectStructuredItemsToNativeChat(page.items)
    }

    // 1. workflow_start -> project populates WeakMap for revision 1
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_start',
        data: {
          callId: 'agy-step-10',
          conversationId: 'conv-10',
          stepIndex: 10,
          description: 'Demo 4 etapas',
          state: 'running',
          phases: [
            { name: 'Etapa 1: Descoberta', status: 'pending', logs: [], agents: [] },
            { name: 'Etapa 2: Análise', status: 'pending', logs: [], agents: [] }
          ],
          agents: [],
          logs: [],
          logPath: '/tmp/task-10.log'
        }
      }
    })
    let projected = projectCurrent()
    let wfMsg = projected.find((m) => m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow'))
    expect(wfMsg).toBeDefined()
    let wfSnap = partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0]
    expect(wfSnap.state).toBe('running')
    expect(wfSnap.agents).toHaveLength(0)

    // 2. workflow_update -> MUST invalidate WeakMap via new object reference
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_update',
        data: {
          callId: 'agy-step-10',
          conversationId: 'conv-10',
          stepIndex: 10,
          description: 'Demo 4 etapas',
          state: 'running',
          currentPhase: 'Etapa 1: Descoberta',
          phases: [
            {
              name: 'Etapa 1: Descoberta',
              status: 'running',
              logs: ['Iniciando descoberta...'],
              agents: [{ id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done', result: '["README.md"]' }]
            },
            { name: 'Etapa 2: Análise', status: 'pending', logs: [], agents: [] }
          ],
          agents: [{ id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done', result: '["README.md"]' }],
          logs: ['Iniciando descoberta...'],
          logPath: '/tmp/task-10.log'
        }
      }
    })
    projected = projectCurrent()
    wfMsg = projected.find((m) => m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow'))
    wfSnap = partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0]
    expect(wfSnap.currentPhase).toBe('Etapa 1: Descoberta')
    expect(wfSnap.phases[0].status).toBe('running')
    expect(wfSnap.agents).toHaveLength(1)
    expect(wfSnap.agents[0].role).toBe('Descobrir arquivos')

    // 3. workflow_done -> MUST project completed state + output
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_done',
        data: {
          callId: 'agy-step-10',
          conversationId: 'conv-10',
          stepIndex: 10,
          description: 'Demo 4 etapas',
          state: 'completed',
          currentPhase: 'Etapa 2: Análise',
          phases: [
            { name: 'Etapa 1: Descoberta', status: 'done', logs: [], agents: [{ id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done' }] },
            { name: 'Etapa 2: Análise', status: 'done', logs: [], agents: [{ id: 'a2', role: 'Analisar README', agentType: 'self', state: 'done' }] }
          ],
          agents: [
            { id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done' },
            { id: 'a2', role: 'Analisar README', agentType: 'self', state: 'done' }
          ],
          logs: ['Iniciando descoberta...', 'Concluído'],
          output: 'Veredito final',
          logPath: '/tmp/task-10.log'
        }
      }
    })
    projected = projectCurrent()
    wfMsg = projected.find((m) => m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow'))
    wfSnap = partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0]
    expect(wfSnap.state).toBe('completed')
    expect(wfSnap.phases.every((p) => p.status === 'done')).toBe(true)
    expect(wfSnap.output).toBe('Veredito final')

    // 4. Multi-chunk assistant reply -> WeakMap must NOT freeze at chunk 1
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'antigravity', kind: 'text', text: 'O workflow de 4 etapas já terminou' }
    })
    projectCurrent() // prime WeakMap with revision 1
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'antigravity', kind: 'text', text: ' (levou 12s) - resumo completo!' }
    })
    projected = projectCurrent()
    const asstMsg = projected.find((m) => m.role === 'assistant' && m.blocks.some((b) => b.type === 'text'))
    const textBlock = asstMsg?.blocks.find((b) => b.type === 'text')
    expect(textBlock && textBlock.type === 'text' ? textBlock.text : '').toBe(
      'O workflow de 4 etapas já terminou (levou 12s) - resumo completo!'
    )

    manager.dispose()
  })

  it('delivers live workflow_update, workflow_done, and multi-chunk text through the real reduceStructuredAgentSession reducer', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession(
      { agent: 'antigravity', workspaceId: 'ws-1' },
      () => 'ws-1'
    )
    const sessionId = String(created.sessionId)

    let reducerState: StructuredAgentSessionState = EMPTY_STRUCTURED_AGENT_SESSION
    let stateChanges = 0
    manager.subscribeSession(sessionId, (resp) => {
      const event = resp.result as AgentSessionSubscribeEvent
      const next = reduceStructuredAgentSession(reducerState, { type: 'event', event })
      if (next !== reducerState) {
        stateChanges += 1
        reducerState = next
      }
    })

    await manager.sendTurn({ sessionId, text: 'Run 4-stage demo' })
    const changesBeforeStart = stateChanges

    // 1. workflow_start
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_start',
        data: {
          callId: 'agy-step-10',
          conversationId: 'conv-10',
          stepIndex: 10,
          description: 'Demo 4 etapas',
          state: 'running',
          phases: [
            { name: 'Etapa 1: Descoberta', status: 'pending', logs: [], agents: [] },
            { name: 'Etapa 2: Análise', status: 'pending', logs: [], agents: [] }
          ],
          agents: [],
          logs: [],
          logPath: '/tmp/task-10.log'
        }
      }
    })
    expect(stateChanges).toBeGreaterThan(changesBeforeStart)
    const changesAfterStart = stateChanges

    // 2. workflow_update (same sequence, higher revision) MUST NOT be dropped as noop by reducer!
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_update',
        data: {
          callId: 'agy-step-10',
          conversationId: 'conv-10',
          stepIndex: 10,
          description: 'Demo 4 etapas',
          state: 'running',
          currentPhase: 'Etapa 1: Descoberta',
          phases: [
            {
              name: 'Etapa 1: Descoberta',
              status: 'running',
              logs: ['Descobrindo...'],
              agents: [{ id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done', result: '["README.md"]' }]
            },
            { name: 'Etapa 2: Análise', status: 'pending', logs: [], agents: [] }
          ],
          agents: [{ id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done', result: '["README.md"]' }],
          logs: ['Descobrindo...'],
          logPath: '/tmp/task-10.log'
        }
      }
    })
    expect(stateChanges).toBeGreaterThan(changesAfterStart)
    let msgs = projectStructuredItemsToNativeChat(reducerState.items)
    let wfMsg = msgs.find((m) => m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow'))
    expect(partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0].agents).toHaveLength(1)

    // 3. workflow_done MUST transition reducer state to completed
    const changesAfterUpdate = stateChanges
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_done',
        data: {
          callId: 'agy-step-10',
          conversationId: 'conv-10',
          stepIndex: 10,
          description: 'Demo 4 etapas',
          state: 'completed',
          currentPhase: 'Etapa 2: Análise',
          phases: [
            { name: 'Etapa 1: Descoberta', status: 'done', logs: [], agents: [{ id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done' }] },
            { name: 'Etapa 2: Análise', status: 'done', logs: [], agents: [{ id: 'a2', role: 'Analisar README', agentType: 'self', state: 'done' }] }
          ],
          agents: [
            { id: 'a1', role: 'Descobrir arquivos', agentType: 'self', state: 'done' },
            { id: 'a2', role: 'Analisar README', agentType: 'self', state: 'done' }
          ],
          logs: ['Descobrindo...', 'Pronto'],
          output: 'Veredito final',
          logPath: '/tmp/task-10.log'
        }
      }
    })
    expect(stateChanges).toBeGreaterThan(changesAfterUpdate)
    msgs = projectStructuredItemsToNativeChat(reducerState.items)
    wfMsg = msgs.find((m) => m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow'))
    const finalWf = partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0]
    expect(finalWf.state).toBe('completed')
    expect(finalWf.output).toBe('Veredito final')
    expect(finalWf.phases.every((p) => p.status === 'done')).toBe(true)

    manager.dispose()
  })

  it('ignores stale workflow_update after workflow_done and survives background workflow across turns', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession(
      { agent: 'antigravity', workspaceId: 'ws-1' },
      () => 'ws-1'
    )
    const sessionId = String(created.sessionId)

    let reducerState: StructuredAgentSessionState = EMPTY_STRUCTURED_AGENT_SESSION
    manager.subscribeSession(sessionId, (resp) => {
      reducerState = reduceStructuredAgentSession(reducerState, {
        type: 'event',
        event: resp.result as AgentSessionSubscribeEvent
      })
    })

    // Turn 1 starts a background workflow and finishes its own turn while workflow is still running
    await manager.sendTurn({ sessionId, text: 'Start background workflow' })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_start',
        data: {
          callId: 'agy-bg-1',
          description: 'BG Workflow',
          state: 'running',
          phases: [{ name: 'Stage 1', status: 'running', logs: [], agents: [] }],
          agents: [],
          logs: []
        }
      }
    })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'antigravity', kind: 'turn_complete' }
    })

    // Workflow must STILL be running after Turn 1 completes
    let wfMsg = projectStructuredItemsToNativeChat(reducerState.items).find((m) =>
      m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow')
    )
    expect(partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0].state).toBe('running')

    // Turn 2 runs while background workflow completes
    await manager.sendTurn({ sessionId, text: 'Vai me avisando' })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_done',
        data: {
          callId: 'agy-bg-1',
          description: 'BG Workflow',
          state: 'completed',
          phases: [{ name: 'Stage 1', status: 'done', logs: [], agents: [] }],
          agents: [{ id: 'a1', role: 'Worker 1', agentType: 'self', state: 'done' }],
          logs: ['done'],
          output: 'OK'
        }
      }
    })

    // Stale running update arriving AFTER workflow_done MUST be ignored
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_update',
        data: {
          callId: 'agy-bg-1',
          description: 'BG Workflow',
          state: 'running',
          phases: [{ name: 'Stage 1', status: 'running', logs: [], agents: [] }],
          agents: [],
          logs: []
        }
      }
    })

    wfMsg = projectStructuredItemsToNativeChat(reducerState.items).find((m) =>
      m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow')
    )
    const settled = partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0]
    expect(settled.state).toBe('completed')
    expect(settled.output).toBe('OK')

    manager.dispose()
  })

  it('handles 100 rapid workflow updates and 300 streamed text chunks cleanly within performance budget', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession(
      { agent: 'antigravity', workspaceId: 'ws-1' },
      () => 'ws-1'
    )
    const sessionId = String(created.sessionId)

    let reducerState: StructuredAgentSessionState = EMPTY_STRUCTURED_AGENT_SESSION
    manager.subscribeSession(sessionId, (resp) => {
      reducerState = reduceStructuredAgentSession(reducerState, {
        type: 'event',
        event: resp.result as AgentSessionSubscribeEvent
      })
    })

    await manager.sendTurn({ sessionId, text: 'Stress test' })
    const t0 = performance.now()

    for (let i = 1; i <= 100; i++) {
      fake.emit('chat.delta', {
        sessionId: 'backend-sess-1',
        event: {
          adapter: 'antigravity',
          kind: i === 1 ? 'workflow_start' : i === 100 ? 'workflow_done' : 'workflow_update',
          data: {
            callId: 'agy-stress',
            description: 'Stress Workflow',
            state: i === 100 ? 'completed' : 'running',
            currentPhase: `Phase ${Math.ceil(i / 25)}`,
            phases: [1, 2, 3, 4].map((p) => ({
              name: `Phase ${p}`,
              status: i === 100 ? 'done' : p < Math.ceil(i / 25) ? 'done' : p === Math.ceil(i / 25) ? 'running' : 'pending',
              logs: [],
              agents: []
            })),
            agents: Array.from({ length: Math.min(i, 20) }, (_, idx) => ({
              id: `ag-${idx}`,
              role: `Agent ${idx + 1}`,
              agentType: 'self',
              state: i === 100 ? 'done' : 'working'
            })),
            logs: [`tick ${i}`],
            ...(i === 100 ? { output: 'STRESS_OK' } : {})
          }
        }
      })
    }

    for (let i = 0; i < 300; i++) {
      fake.emit('chat.delta', {
        sessionId: 'backend-sess-1',
        event: { adapter: 'antigravity', kind: 'text', text: `w${i} ` }
      })
    }

    const projected = projectStructuredItemsToNativeChat(reducerState.items)
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(1000)

    const wfMsg = projected.find((m) =>
      m.blocks.some((b) => b.type === 'tool-call' && b.name === 'run_workflow')
    )
    const wf = partitionWorkflowToolBlocks(wfMsg!.blocks).workflows[0]
    expect(wf.state).toBe('completed')
    expect(wf.agents).toHaveLength(20)
    expect(wf.output).toBe('STRESS_OK')

    const asstMsg = projected.find((m) => m.role === 'assistant' && m.blocks.some((b) => b.type === 'text'))
    const txt = asstMsg?.blocks.find((b) => b.type === 'text')
    expect(txt && txt.type === 'text' ? txt.text.endsWith('w299 ') : false).toBe(true)

    manager.dispose()
  })
})

describe('partitionWorkflowToolBlocks and extractNativeChatWorkflow', () => {
  it('partitions run_workflow blocks out of normal tool rows and supports fallback log parsing', () => {
    const blocks: NativeChatBlock[] = [
      {
        type: 'tool-call',
        name: 'run_workflow',
        callId: 'call-wf-1',
        state: 'completed',
        input: { Description: 'Fallback Workflow' }
      },
      {
        type: 'tool-result',
        callId: 'call-wf-1',
        output:
          'Workflow "Fallback Workflow" completed.\nLogs:\n- [phase] Investigate\n- [agent:self] Worker A: done (u-1): "ok"\n- [phase] Finalize\n- done\nOutput:\n["ok"]'
      },
      {
        type: 'tool-call',
        name: 'view_file',
        callId: 'call-read-1',
        state: 'completed',
        input: { Path: 'README.md' }
      }
    ]

    const { workflows, remainingBlocks } = partitionWorkflowToolBlocks(blocks)
    expect(workflows).toHaveLength(1)
    expect(workflows[0].description).toBe('Fallback Workflow')
    expect(workflows[0].state).toBe('completed')
    expect(workflows[0].phases.map((p) => `${p.name}:${p.status}`)).toEqual([
      'Investigate:done',
      'Finalize:done'
    ])
    expect(workflows[0].agents).toHaveLength(1)
    expect(workflows[0].agents[0].role).toBe('Worker A')
    expect(workflows[0].output).toBe('["ok"]')

    // Paired tool-result for run_workflow must not leak into remainingBlocks
    expect(remainingBlocks).toHaveLength(1)
    expect(remainingBlocks[0].type).toBe('tool-call')
    if (remainingBlocks[0].type === 'tool-call') {
      expect(remainingBlocks[0].name).toBe('view_file')
    }

    // Non-workflow tool call returns null
    expect(
      extractNativeChatWorkflow({
        type: 'tool-call',
        name: 'run_command',
        input: {}
      })
    ).toBeNull()
  })

  it('supports Antigravity update_steps, Gemini write_todos, ArtifactMetadata cards, and Gemini tool_result preservation', async () => {
    // 1. Antigravity update_steps checklist normalization
    const agySteps = normalizeNativeChatTaskList('update_steps', {
      steps: [
        { title: 'Investigate codebase', status: 'done' },
        { title: 'Implement fix', status: 'in_progress' },
        { title: 'Verify tests', status: 'pending' }
      ]
    })
    expect(agySteps?.tasks).toEqual([
      { content: 'Investigate codebase', status: 'completed' },
      { content: 'Implement fix', status: 'in_progress' },
      { content: 'Verify tests', status: 'pending' }
    ])

    // 2. Gemini CLI write_todos checklist normalization
    const gemTodos = normalizeNativeChatTaskList('write_todos', {
      todos: [
        { description: 'Search docs', status: 'completed' },
        { description: 'Patch parser', status: 'in_progress' }
      ]
    })
    expect(gemTodos?.tasks).toEqual([
      { content: 'Search docs', status: 'completed' },
      { content: 'Patch parser', status: 'in_progress' }
    ])

    // 3. ArtifactMetadata card partitioning
    const blocks: NativeChatBlock[] = [
      {
        type: 'tool-call',
        name: 'write_file',
        callId: 'art-1',
        state: 'completed',
        input: {
          Path: '/brain/plan.md',
          Content: '# Plan\nStep 1',
          ArtifactMetadata: {
            Summary: 'Implementation plan for Gemini CLI support',
            UserFacing: true,
            RequestFeedback: true
          }
        }
      },
      { type: 'tool-result', callId: 'art-1', output: 'Created file.' },
      { type: 'tool-call', name: 'view_file', callId: 'v-1', input: { Path: 'a.ts' } }
    ]
    const { artifacts, remainingBlocks } = partitionArtifactToolBlocks(blocks)
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0].fileName).toBe('plan.md')
    expect(artifacts[0].requestFeedback).toBe(true)
    expect(remainingBlocks).toHaveLength(1)

    // 4. Gemini CLI tool_result omits name/input -> session manager preserves original name/input & tracks subagent
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession({ agent: 'gemini', workspaceId: 'ws-1' }, () => 'ws-1')
    const sessionId = String(created.sessionId)
    expect((manager.getModelCatalog('gemini').models as unknown[]).length).toBeGreaterThanOrEqual(3)

    await manager.sendTurn({ sessionId, text: 'Investigate' })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'gemini',
        kind: 'tool_call_start',
        data: {
          callId: 'g-tool-1',
          name: 'codebase_investigator',
          input: { objective: 'Map auth module' }
        }
      }
    })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'gemini',
        kind: 'tool_call_done',
        data: {
          callId: 'g-tool-1',
          name: 'tool',
          output: 'Auth uses JWT'
        }
      }
    })
    const page = manager.getHistory(sessionId).page as { items: Array<Record<string, unknown>> }
    const toolItem = page.items.find((i) => (i.body as Record<string, unknown>).callId === 'g-tool-1')
    expect((toolItem?.body as Record<string, unknown>).name).toBe('codebase_investigator')
    expect((toolItem?.body as Record<string, unknown>).input).toEqual({ objective: 'Map auth module' })
    manager.dispose()
  })

  it('coalesces parallel Claude tool_calls_batch/tool_results_batch into single frames and bounds settled workflows', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession({ agent: 'claude', workspaceId: 'ws-1' }, () => 'ws-1')
    const sessionId = String(created.sessionId)

    let batchFrames = 0
    let reducerState: StructuredAgentSessionState = EMPTY_STRUCTURED_AGENT_SESSION
    manager.subscribeSession(sessionId, (resp) => {
      const event = resp.result as AgentSessionSubscribeEvent
      if (event.type === 'batch') batchFrames += 1
      reducerState = reduceStructuredAgentSession(reducerState, { type: 'event', event })
    })

    await manager.sendTurn({ sessionId, text: 'Inspect 3 files' })
    const beforeCalls = batchFrames

    // 3 parallel tool_use calls arrive in ONE batch frame
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'claude',
        kind: 'tool_calls_batch',
        data: {
          toolCalls: [
            { callId: 'c1', name: 'Read', input: { file_path: 'a.rs' } },
            { callId: 'c2', name: 'Read', input: { file_path: 'b.rs' } },
            { callId: 'c3', name: 'Read', input: { file_path: 'c.rs' } }
          ]
        }
      }
    })
    expect(batchFrames - beforeCalls).toBe(1)

    // 3 parallel tool_result blocks arrive in ONE batch frame
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'claude',
        kind: 'tool_results_batch',
        data: {
          results: [
            { callId: 'c1', output: 'A', isError: false },
            { callId: 'c2', output: 'B', isError: false },
            { callId: 'c3', output: 'C', isError: true }
          ]
        }
      }
    })
    expect(batchFrames - beforeCalls).toBe(2)

    const toolMsgs = projectStructuredItemsToNativeChat(reducerState.items).filter((m) =>
      m.blocks.some((b) => b.type === 'tool-call')
    )
    expect(toolMsgs).toHaveLength(3)

    // Eviction bound: 65 settled workflows should be capped at 50 in batch/snapshot backgroundTasks state
    let lastBatchBg: { tasks?: unknown[]; settledTasks?: unknown[] } | undefined
    const unsubInspect = manager.subscribeSession(sessionId, (resp) => {
      const ev = resp.result as { type?: string; backgroundTasks?: { tasks?: unknown[]; settledTasks?: unknown[] } }
      if (ev.backgroundTasks) {
        lastBatchBg = ev.backgroundTasks
      }
    })
    for (let i = 0; i < 65; i++) {
      fake.emit('chat.delta', {
        sessionId: 'backend-sess-1',
        event: {
          adapter: 'antigravity',
          kind: 'workflow_done',
          data: {
            callId: `wf-cap-${i}`,
            description: `WF ${i}`,
            state: 'completed',
            phases: [],
            agents: [],
            logs: []
          }
        }
      })
    }
    unsubInspect.unsubscribe()
    expect(lastBatchBg?.settledTasks?.length).toBeLessThanOrEqual(50)
    // Status summary backgroundTasks is a flat array of running tasks (undefined when all settled)
    const sessions = (manager.listSessions().sessions as Array<Record<string, unknown>>)
    expect(sessions[0]?.backgroundTasks).toBeUndefined()

    manager.dispose()
  })

  it('preserves submissions reference across deltas, emits valid turn outcomes, and exposes flat backgroundTasks array in status summary', async () => {
    const fake = createFakeTransport()
    const manager = new HarpiaAgentSessionManager(fake.transport)
    const created = await manager.createSession({ agent: 'gemini', workspaceId: 'ws-1' }, () => 'ws-1')
    const sessionId = String(created.sessionId)
    expect((created.session as Record<string, unknown>).model).toBe('gemini-2.5-pro')

    let reducerState: StructuredAgentSessionState = EMPTY_STRUCTURED_AGENT_SESSION
    const deltaBatchSubmissionCounts: number[] = []
    manager.subscribeSession(sessionId, (resp) => {
      const event = resp.result as AgentSessionSubscribeEvent
      if (event.type === 'batch') {
        deltaBatchSubmissionCounts.push(event.batch.submissions?.length ?? 0)
      }
      reducerState = reduceStructuredAgentSession(reducerState, { type: 'event', event })
    })

    await manager.sendTurn({ sessionId, text: 'Hello' })
    const submissionsRefAfterSend = reducerState.submissions

    // Stream text deltas -> batch.submissions must be empty so reducerState.submissions keeps reference identity
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'gemini', kind: 'text', text: 'Part 1 ' }
    })
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'gemini', kind: 'text', text: 'Part 2' }
    })
    expect(reducerState.submissions).toBe(submissionsRefAfterSend)
    expect(deltaBatchSubmissionCounts[0]).toBe(1) // sendTurn
    expect(deltaBatchSubmissionCounts[1]).toBe(0) // delta 1
    expect(deltaBatchSubmissionCounts[2]).toBe(0) // delta 2

    // Running workflow -> status summary backgroundTasks must be a flat array
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: {
        adapter: 'antigravity',
        kind: 'workflow_start',
        data: { callId: 'wf-live', description: 'Live WF', phases: [], agents: [], logs: [] }
      }
    })
    const liveSummary = (manager.listSessions().sessions as Array<Record<string, unknown>>)[0]
    expect(Array.isArray(liveSummary?.backgroundTasks)).toBe(true)
    expect((liveSummary?.backgroundTasks as unknown[]).length).toBe(1)

    // Turn completion -> outcome must be 'success' (valid AGENT_JOURNAL_TURN_OUTCOMES)
    fake.emit('chat.delta', {
      sessionId: 'backend-sess-1',
      event: { adapter: 'gemini', kind: 'turn_complete' }
    })
    const turnItem = reducerState.items.find((i) => i.body.kind === 'turn')
    expect((turnItem?.body as Record<string, unknown>)?.outcome).toBe('success')

    // Turn interruption via stopTurn -> outcome must be 'cancellation'
    await manager.sendTurn({ sessionId, text: 'Cancel me' })
    await manager.stopTurn(sessionId)
    const turns = reducerState.items.filter((i) => i.body.kind === 'turn')
    const cancelledTurn = turns[turns.length - 1]
    expect((cancelledTurn?.body as Record<string, unknown>)?.state).toBe('interrupted')
    expect((cancelledTurn?.body as Record<string, unknown>)?.outcome).toBe('cancellation')

    // Artifact error pairing + WeakMap memo stability
    const errBlocks: NativeChatBlock[] = [
      {
        type: 'tool-call',
        name: 'replace_file_content',
        callId: 'art-err',
        input: {
          TargetFile: '/brain/spec.md',
          ReplacementContent: 'content',
          ArtifactMetadata: { Summary: 'Spec update', UserFacing: true, RequestFeedback: false }
        }
      },
      { type: 'tool-result', callId: 'art-err', isError: true, output: 'Permission denied' }
    ]
    const firstPart = partitionArtifactToolBlocks(errBlocks)
    const secondPart = partitionArtifactToolBlocks(errBlocks)
    expect(firstPart.artifacts).toHaveLength(1)
    expect(firstPart.artifacts[0].state).toBe('failed')
    expect(firstPart.artifacts[0].errorMessage).toBe('Permission denied')
    expect(secondPart.artifacts[0]).toBe(firstPart.artifacts[0])

    manager.dispose()
  })
})
