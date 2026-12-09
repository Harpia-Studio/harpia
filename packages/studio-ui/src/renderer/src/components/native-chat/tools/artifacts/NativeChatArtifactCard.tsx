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
  const isFailed = artifact.state === 'failed'

  return (
    <div
      data-native-chat-artifact-card
      data-artifact-state={artifact.state}
      className={cn(
        'min-w-0 overflow-hidden rounded-[10px] border bg-chat-code-surface/55 font-sans text-sm',
        isFailed ? 'border-destructive/50' : 'border-chat-code-border'
      )}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-chat-code-border/70 bg-chat-pane/50 px-3 py-2">
        <FileText
          aria-hidden
          className={cn('size-3.5 shrink-0', isFailed ? 'text-destructive' : 'text-[#D9531E]')}
        />
        <span
          className="min-w-0 truncate font-medium text-chat-foreground"
          title={artifact.path}
        >
          {artifact.fileName}
        </span>
        {isFailed ? (
          <span className="ml-auto shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
            Failed
          </span>
        ) : artifact.requestFeedback ? (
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
        {isFailed && artifact.errorMessage ? (
          <p className="mt-1.5 font-mono text-xs text-destructive [overflow-wrap:anywhere]">
            {artifact.errorMessage}
          </p>
        ) : null}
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
              <pre
                data-native-chat-code-content
                className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-chat-code-border bg-chat-code-surface p-2 font-mono text-xs text-chat-foreground scrollbar-sleek [overflow-wrap:anywhere]"
              >
                {artifact.contentPreview}
              </pre>
            </NativeChatExpandable>
          </div>
        ) : null}
      </div>
    </div>
  )
})
