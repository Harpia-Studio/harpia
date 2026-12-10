import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Layers, X } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import { withInteractiveVariantBridge } from '@/store/collab/ui-explore-parser'
import { TeamDecisionCard } from './TeamDecisionCard'

export function TeamArtifactDecisionModal(): React.JSX.Element | null {
  const viewerState = useTeamCollabStore((s) => s.viewerState)
  const topics = useTeamCollabStore((s) => s.topics)
  const members = useTeamCollabStore((s) => s.members)
  const closeArtifactViewer = useTeamCollabStore((s) => s.closeArtifactViewer)

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [activeVariant, setActiveVariant] = useState<number | null>(
    viewerState?.initialVariant ?? null
  )

  useEffect(() => {
    setActiveVariant(viewerState?.initialVariant ?? null)
  }, [viewerState])

  useEffect(() => {
    if (!viewerState) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        closeArtifactViewer()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewerState, closeArtifactViewer])

  const attachment = useMemo(() => {
    if (!viewerState) return null
    return (
      viewerState.message.attachments.find((a) => a.id === viewerState.attachmentId) ??
      viewerState.message.attachments.find((a) => a.kind === 'html-artifact') ??
      null
    )
  }, [viewerState])

  const topic = useMemo(
    () => (viewerState ? topics.find((t) => t.id === viewerState.topicId) ?? null : null),
    [topics, viewerState]
  )

  const srcDoc = useMemo(() => {
    if (!attachment?.content) return ''
    return withInteractiveVariantBridge(attachment.content, viewerState?.initialVariant)
  }, [attachment?.content, viewerState?.initialVariant])

  if (!viewerState || !attachment) return null

  const decision = viewerState.message.decision
  const variantOptions = decision?.options.filter((o) => typeof o.variantIndex === 'number') ?? []

  const selectVariant = (variantIndex: number): void => {
    setActiveVariant(variantIndex)
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'harpia:select-variant', variant: variantIndex },
      '*'
    )
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={attachment.title}
      onClick={closeArtifactViewer}
    >
      <div
        className="flex h-[88vh] w-[94vw] max-w-[1440px] flex-col overflow-hidden rounded-xl border border-border bg-[#0F1115] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border bg-[#151820] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Layers className="size-4 shrink-0 text-[#D9531E]" />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-foreground">{attachment.title}</p>
              {topic ? (
                <p className="truncate text-[11px] text-muted-foreground">
                  Topic: {topic.title} · Shared by {viewerState.message.senderName}
                </p>
              ) : null}
            </div>
          </div>

          {variantOptions.length > 0 ? (
            <div className="flex items-center gap-1 rounded-lg border border-border/80 bg-[#0F1115] p-1">
              {variantOptions.map((opt) => {
                const vIdx = opt.variantIndex ?? 1
                const isActive = activeVariant === vIdx
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => selectVariant(vIdx)}
                    className={cn(
                      'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                      isActive
                        ? 'bg-[#D9531E] text-white'
                        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                    )}
                  >
                    {vIdx}. {opt.label}
                  </button>
                )
              })}
            </div>
          ) : null}

          <button
            type="button"
            onClick={closeArtifactViewer}
            aria-label="Close artifact viewer"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="relative flex min-h-[360px] flex-1 bg-[#0B0D11]">
            {srcDoc ? (
              <iframe
                ref={iframeRef}
                sandbox="allow-scripts"
                srcDoc={srcDoc}
                title={attachment.title}
                className="h-full w-full border-0 bg-[#0F1115]"
              />
            ) : (
              <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
                No inline HTML content available for this artifact.
              </div>
            )}
          </div>

          {decision ? (
            <aside className="flex w-full shrink-0 flex-col gap-3 overflow-y-auto border-t border-border bg-[#14171F] p-4 lg:w-[360px] lg:border-l lg:border-t-0">
              {viewerState.message.body.trim() ? (
                <div className="rounded-lg border border-border/70 bg-background/60 p-3 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap">
                  {viewerState.message.body}
                </div>
              ) : null}
              <TeamDecisionCard
                decision={decision}
                members={members}
                topicTitle={topic?.title ?? 'Team Topic'}
                activeVariant={activeVariant}
                onPreviewVariant={selectVariant}
              />
            </aside>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  )
}
