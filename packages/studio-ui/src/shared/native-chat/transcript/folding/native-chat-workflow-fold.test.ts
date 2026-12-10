import { describe, expect, it } from 'vitest'
import type { NativeChatMessage } from '../../native-chat-types'
import { nativeChatTurnFoldRow } from './native-chat-turn-fold'
import { nativeChatWorkRunMember } from './native-chat-work-run'

function makeWorkflowMessage(): NativeChatMessage {
  return {
    id: 'msg-wf-1',
    role: 'assistant',
    state: 'completed',
    blocks: [
      {
        type: 'tool-call',
        callId: 'agy-step-8',
        name: 'run_workflow',
        state: 'running',
        input: {
          Description: 'Workflow de teste em 3 etapas',
          __harpiaWorkflow: {
            callId: 'agy-step-8',
            description: 'Workflow de teste em 3 etapas',
            state: 'running',
            phases: [
              { name: 'Etapa 1: Mapeamento inicial', status: 'running', logs: [], agents: [] },
              { name: 'Etapa 2: Leitura', status: 'pending', logs: [], agents: [] },
              { name: 'Etapa 3: Síntese final', status: 'pending', logs: [], agents: [] }
            ],
            agents: [],
            logs: []
          }
        }
      }
    ]
  } as unknown as NativeChatMessage
}

describe('workflow card folding invariants', () => {
  it('marks run_workflow rows as outlivesTurn so Worked-for collapse never hides them', () => {
    const msg = makeWorkflowMessage()
    const row = nativeChatTurnFoldRow(msg, 'turn-1', undefined, false)
    expect(row.outlivesTurn).toBe(true)
  })

  it('excludes run_workflow rows from collapsible tool work runs', () => {
    const msg = makeWorkflowMessage()
    expect(nativeChatWorkRunMember(msg, false, false)).toBeNull()
    expect(nativeChatWorkRunMember(msg, false, true)).toBeNull()
  })
})
