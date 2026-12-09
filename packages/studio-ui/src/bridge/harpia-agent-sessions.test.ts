import { describe, expect, it } from 'vitest'
import type { HarpiaTransport } from '@harpia/protocol'
import { HarpiaAgentSessionManager } from './harpia-agent-sessions'
import {
  extractNativeChatWorkflow,
  partitionWorkflowToolBlocks
} from '../shared/native-chat/tools/native-chat-workflow'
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
})
