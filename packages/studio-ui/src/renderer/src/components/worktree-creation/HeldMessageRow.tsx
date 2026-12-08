import React from 'react'
import { NativeChatUserMessageRow } from '@/components/native-chat/messages/rows/NativeChatUserMessageRow'
import type { NativeChatComposerDraftImage } from '@/components/native-chat/drafts/native-chat-composer-draft-storage'
import { pendingCreationChatDraftScopeKey } from '@/lib/workspace/creation/pending-worktree-creation'
import type { NativeChatMessage } from '../../../../shared/native-chat/native-chat-types'
import { deriveNativeChatRowContent } from '../../../../shared/native-chat/transcript/row-content/native-chat-row-content'

/** The first message a pending chat took before its workspace existed, shown as the user's own message. */
export function HeldMessageRow({
  creationId,
  text,
  images
}: {
  creationId: string
  text: string
  images?: readonly NativeChatComposerDraftImage[]
}): React.JSX.Element {
  const rowRef = React.useRef<HTMLDivElement | null>(null)
  const message = React.useMemo(
    (): NativeChatMessage => ({
      id: `${pendingCreationChatDraftScopeKey(creationId)}:first-message`,
      role: 'user',
      blocks: [
        { type: 'text', text },
        ...(images ?? []).map(({ path }) => ({ type: 'image-ref' as const, path }))
      ],
      timestamp: null,
      source: 'transcript'
    }),
    [creationId, images, text]
  )
  const { markdown, prose } = deriveNativeChatRowContent(message.blocks)
  return (
    <NativeChatUserMessageRow
      message={message}
      markdown={markdown}
      prose={prose}
      rowRef={rowRef}
      onRefolded={() => {}}
    />
  )
}
