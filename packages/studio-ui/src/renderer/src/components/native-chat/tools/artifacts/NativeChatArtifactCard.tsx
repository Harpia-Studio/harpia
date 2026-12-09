import { memo, useContext } from 'react'
import { ChevronRight, FileText } from 'lucide-react'
import { cn } from '@/lib/class-names'
import type { NativeChatArtifactCardData } from '../../../../../../shared/native-chat/tools/native-chat-artifact'
import { NativeChatExpandable } from '../../messages/disclosure/NativeChatExpandable'
import { useNativeChatDisclosure } from '../../messages/disclosure/native-chat-disclosure-store'
import { NativeChatTranscriptScrollContext } from '../../viewport/scroll/native-chat-transcript-scroll-context'

export const NativeChatArtifactCard = memo(function NativeChatArtifactCard({
  artifact
}: {
  artifact: NativeChatArtifactCardData
}): React.JSX.Element {
  const previewDisclosure = useNativeChatDisclosure(`artifact:${artifact.callId}`, false)
  const transcriptScroll = useContext(NativeChatTranscriptScrollContext)
  const hasPreview = Boolean(artifact.contentPreview)

  return (
    <div
      data-native-chat-artifact-card
      className="min-w-0 overflow-hidden rounded-[10px] border border-chat-code-border bg-chat-code-surface/55 font-sans text-sm"
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-chat-code-border/70 bg-chat-pane/50 px-3 py-2">
        <FileText aria-hidden className="size-3.5 shrink-0 text-[#D9531E]" />
        <span
          className="min-w-0 truncate font-medium text-chat-foreground"
          title={artifact.path}
        >
          {artifact.fileName}
        </span>
        {artifact.requestFeedback ? (
          <span className="ml-auto shrink-0 rounded-md border border-[#D9531E]/40 bg-[#D9531E]/12 px-1.5 py-0.5 text-[11px] font-medium text-chat-foreground">
            Review requested
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-xs text-chat-foreground-faint">Artifact</span>
        )}
      </div>
      <div className="px-3 py-2">
        <p className="text-xs leading-relaxed text-chat-foreground-faint [overflow-wrap:anywhere]">
          {artifact.summary}
        </p>
        {hasPreview ? (
          <div className="mt-2 border-t border-chat-code-border/60 pt-1.5">
            <button
              type="button"
              aria-expanded={previewDisclosure.open}
              onClick={() => {
                if (!previewDisclosure.open) {
                  transcriptScroll?.readerLeavesEnd()
                }
                previewDisclosure.setOpen(!previewDisclosure.open)
              }}
              className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-chat-foreground-faint hover:text-chat-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span>{previewDisclosure.open ? 'Hide preview' : 'Show preview'}</span>
              <ChevronRight
                aria-hidden
                className={cn(
                  'ml-auto size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                  previewDisclosure.open && 'rotate-90'
                )}
              />
            </button>
            <NativeChatExpandable open={previewDisclosure.open}>
              {previewDisclosure.open ? (
                <pre
                  data-native-chat-code-content
                  className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-chat-code-border bg-chat-code-surface p-2 font-mono text-xs text-chat-foreground scrollbar-sleek [overflow-wrap:anywhere]"
                >
                  {artifact.contentPreview}
                </pre>
              ) : null}
            </NativeChatExpandable>
          </div>
        ) : null}
      </div>
    </div>
  )
})
