import {
  isToolCallBlock,
  isToolResultBlock,
  type NativeChatBlock,
  type NativeChatToolCallBlock
} from '../native-chat-types'
import { pairNativeChatToolResults } from './native-chat-tool-pairing'

export type NativeChatArtifactCardData = {
  callId: string
  path: string
  fileName: string
  summary: string
  requestFeedback: boolean
  contentPreview?: string
  state: 'running' | 'completed' | 'failed'
}

export function isAntigravityArtifactToolCall(block: NativeChatBlock): block is NativeChatToolCallBlock {
  if (!isToolCallBlock(block)) return false
  const name = block.name.toLowerCase()
  if (name !== 'write_file' && name !== 'edit_file' && name !== 'write_to_file') return false
  if (!block.input || typeof block.input !== 'object') return false
  const rec = block.input as Record<string, unknown>
  const meta = rec.ArtifactMetadata
  if (!meta || typeof meta !== 'object') return false
  const metaRec = meta as Record<string, unknown>
  return metaRec.UserFacing !== false && typeof metaRec.Summary === 'string' && metaRec.Summary.trim().length > 0
}

export function extractNativeChatArtifact(block: NativeChatToolCallBlock): NativeChatArtifactCardData | null {
  if (!isAntigravityArtifactToolCall(block)) return null
  const rec = block.input as Record<string, unknown>
  const meta = rec.ArtifactMetadata as Record<string, unknown>
  const rawPath = String(rec.Path ?? rec.TargetFile ?? rec.path ?? 'artifact.md')
  const fileName = rawPath.split(/[\\/]/).pop() || rawPath
  const rawContent =
    typeof rec.Content === 'string'
      ? rec.Content
      : typeof rec.Replacement === 'string'
        ? rec.Replacement
        : undefined
  return {
    callId: block.callId ?? `artifact-${fileName}`,
    path: rawPath,
    fileName,
    summary: String(meta.Summary ?? '').trim(),
    requestFeedback: meta.RequestFeedback === true,
    ...(rawContent ? { contentPreview: rawContent.slice(0, 4096) } : {}),
    state: block.state ?? 'completed'
  }
}

const NO_ARTIFACTS: NativeChatArtifactCardData[] = []

export function partitionArtifactToolBlocks(blocks: readonly NativeChatBlock[]): {
  artifacts: NativeChatArtifactCardData[]
  remainingBlocks: NativeChatBlock[]
} {
  // Fast path: zero allocations when no user-facing ArtifactMetadata tool call is present.
  let hasArtifact = false
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (b && isAntigravityArtifactToolCall(b)) {
      hasArtifact = true
      break
    }
  }
  if (!hasArtifact) {
    return { artifacts: NO_ARTIFACTS, remainingBlocks: blocks as NativeChatBlock[] }
  }
  const { resultByCall, pairedResults } = pairNativeChatToolResults(blocks)
  const artifacts: NativeChatArtifactCardData[] = []
  const consumedResults = new Set<NativeChatBlock>()
  const remainingBlocks: NativeChatBlock[] = []

  for (const block of blocks) {
    if (isAntigravityArtifactToolCall(block)) {
      const artifact = extractNativeChatArtifact(block)
      if (artifact) {
        artifacts.push(artifact)
        const paired = resultByCall.get(block)
        if (paired && pairedResults.has(paired)) {
          consumedResults.add(paired)
        }
        continue
      }
    }
    if (isToolResultBlock(block) && consumedResults.has(block)) {
      continue
    }
    remainingBlocks.push(block)
  }

  return { artifacts, remainingBlocks }
}
