import {
  isToolCallBlock,
  isToolResultBlock,
  type NativeChatBlock,
  type NativeChatToolCallBlock,
  type NativeChatToolResultBlock
} from '../native-chat-types'
import { pairNativeChatToolResults } from './native-chat-tool-pairing'

export type NativeChatArtifactCardData = {
  callId: string
  path: string
  fileName: string
  summary: string
  requestFeedback: boolean
  contentPreview?: string
  errorMessage?: string
  state: 'running' | 'completed' | 'failed'
}

export function isAntigravityArtifactToolCall(block: NativeChatBlock): block is NativeChatToolCallBlock {
  if (!isToolCallBlock(block)) return false
  const name = block.name.toLowerCase()
  if (
    name !== 'write_file' &&
    name !== 'edit_file' &&
    name !== 'write_to_file' &&
    name !== 'replace_file_content'
  ) {
    return false
  }
  if (!block.input || typeof block.input !== 'object') return false
  const rec = block.input as Record<string, unknown>
  const meta = rec.ArtifactMetadata
  if (!meta || typeof meta !== 'object') return false
  const metaRec = meta as Record<string, unknown>
  return metaRec.UserFacing !== false && typeof metaRec.Summary === 'string' && metaRec.Summary.trim().length > 0
}

const artifactCardCache = new WeakMap<
  NativeChatToolCallBlock,
  {
    result: NativeChatToolResultBlock | undefined
    blockIndex: number | undefined
    data: NativeChatArtifactCardData | null
  }
>()

export function extractNativeChatArtifact(
  block: NativeChatToolCallBlock,
  result?: NativeChatToolResultBlock,
  blockIndex?: number
): NativeChatArtifactCardData | null {
  if (!isAntigravityArtifactToolCall(block)) return null
  const cached = artifactCardCache.get(block)
  if (cached && cached.result === result && cached.blockIndex === blockIndex) {
    return cached.data
  }
  const rec = block.input as Record<string, unknown>
  const meta = rec.ArtifactMetadata as Record<string, unknown>
  const rawPath = String(rec.Path ?? rec.TargetFile ?? rec.path ?? 'artifact.md')
  const fileName = rawPath.split(/[\\/]/).pop() || rawPath
  const rawContent =
    typeof rec.Content === 'string'
      ? rec.Content
      : typeof rec.CodeContent === 'string'
        ? rec.CodeContent
        : typeof rec.Replacement === 'string'
          ? rec.Replacement
          : typeof rec.ReplacementContent === 'string'
            ? rec.ReplacementContent
            : undefined
  const isFailed = block.state === 'failed' || result?.isError === true
  const state: 'running' | 'completed' | 'failed' = isFailed
    ? 'failed'
    : (block.state ?? (result !== undefined ? 'completed' : 'completed'))
  const errorMessage =
    isFailed && typeof result?.output === 'string' && result.output.trim()
      ? result.output.trim().slice(0, 512)
      : undefined
  const data: NativeChatArtifactCardData = {
    callId: block.callId ?? `artifact-${fileName}-${blockIndex ?? 0}`,
    path: rawPath,
    fileName,
    summary: String(meta.Summary ?? '').trim(),
    requestFeedback: meta.RequestFeedback === true,
    ...(rawContent ? { contentPreview: rawContent.slice(0, 4096) } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    state
  }
  artifactCardCache.set(block, { result, blockIndex, data })
  return data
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

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (!block) continue
    if (isAntigravityArtifactToolCall(block)) {
      const paired = resultByCall.get(block)
      const artifact = extractNativeChatArtifact(block, paired, i)
      if (artifact) {
        artifacts.push(artifact)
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
