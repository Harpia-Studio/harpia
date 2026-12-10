import { useMemo, useRef } from 'react'
import {
  Database,
  FolderOpen,
  Layers,
  Lock,
  SquareDashedMousePointer,
  Trash2
} from 'lucide-react'
import { toast } from 'sonner'
import type { StudioDraftRecord } from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import { prestageArtifactPreview } from '@/store/collab/ui-explore-parser'
import { getActiveHarpiaRuntimeClient } from '../../../../../bridge/install-harpia-api'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'

function formatDraftAge(tsMs: number): string {
  const diffMs = Date.now() - tsMs
  if (diffMs < 60_000) return 'now'
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m`
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h`
  return new Date(tsMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function MyDesignDraftsStrip({
  compact = false
}: {
  compact?: boolean
}): React.JSX.Element {
  const transport = useHarpiaTransport()
  const drafts = useTeamCollabStore((s) => s.drafts)
  const createDraft = useTeamCollabStore((s) => s.createDraft)
  const deleteDraft = useTeamCollabStore((s) => s.deleteDraft)
  const openDraftViewer = useTeamCollabStore((s) => s.openDraftViewer)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // Collapse multiple rounds of the same design into one card pointing to the latest round.
  const latestByGroup = useMemo(() => {
    const byGroup = new Map<string, { latest: StudioDraftRecord; roundCount: number }>()
    for (const d of drafts) {
      const existing = byGroup.get(d.groupKey)
      if (!existing) {
        byGroup.set(d.groupKey, { latest: d, roundCount: 1 })
      } else {
        existing.roundCount += 1
        if (d.roundNumber > existing.latest.roundNumber || d.createdAtMs > existing.latest.createdAtMs) {
          existing.latest = d
        }
      }
    }
    return Array.from(byGroup.values()).sort((a, b) => b.latest.updatedAtMs - a.latest.updatedAtMs)
  }, [drafts])

  const handleOpenLocalFile = async (file: File | undefined): Promise<void> => {
    if (!file) return
    const isHtml = /\.html?$/i.test(file.name) || file.type === 'text/html'
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name)
    if (!isHtml && !isImage) {
      toast.error('Select an HTML preview (.html) or image (.png, .jpg, .webp, .svg)')
      return
    }
    try {
      const liveSession =
        getActiveHarpiaRuntimeClient()?.agentSessions.listLiveSessions()[0]?.sessionId ?? null
      const title = file.name.replace(/\.(html?|png|jpe?g|webp|gif|svg)$/i, '') || file.name
      let created: StudioDraftRecord | null = null
      if (isHtml) {
        const html = await file.text()
        created = await createDraft({
          title,
          groupKey: null,
          kind: null,
          html,
          imageDataUrl: null,
          sourcePath: null,
          linkedSessionId: liveSession,
          manifestJson: null
        })
      } else {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result ?? ''))
          reader.onerror = () => reject(new Error('Could not read image file'))
          reader.readAsDataURL(file)
        })
        created = await createDraft({
          title,
          groupKey: null,
          kind: 'image',
          html: null,
          imageDataUrl: dataUrl,
          sourcePath: null,
          linkedSessionId: liveSession,
          manifestJson: null
        })
      }
      if (created) {
        const initVariant = created.kind === 'ui-explore' ? 1 : null
        openDraftViewer(created.id, initVariant)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not open file in Design Studio')
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = ''
      }
    }
  }

  return (
    <div
      className={cn(
        'rounded-lg border border-amber-500/30 bg-amber-500/[0.04]',
        compact ? 'mt-2 p-2' : 'p-2.5'
      )}
      data-testid="my-design-drafts-strip"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-amber-200">
          <Lock className="size-3 shrink-0" />
          <span className="truncate">
            My Design Workbench{latestByGroup.length > 0 ? ` (${latestByGroup.length})` : ''}
          </span>
        </span>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          title="Open any local HTML preview or image privately in Design Studio"
          className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/35 bg-background/70 px-1.5 py-0.5 text-[10px] font-medium text-amber-100 transition-colors hover:border-[#D9531E] hover:text-white"
        >
          <FolderOpen className="size-2.5" />
          Open File
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".html,.htm,image/*"
          className="hidden"
          onChange={(e) => void handleOpenLocalFile(e.target.files?.[0])}
        />
      </div>

      {latestByGroup.length === 0 ? (
        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
          AI UI previews &amp; DB diagrams land here privately first so you can inspect, drop area
          notes, refine with AI, and click <strong>Send to Team</strong> when ready.
        </p>
      ) : (
        <div className="mt-2 max-h-44 space-y-1 overflow-y-auto pr-0.5 scrollbar-sleek">
          {latestByGroup.map(({ latest, roundCount }) => {
            const openNotes = latest.annotations.filter((a) => a.status === 'open').length
            const isDb = latest.kind === 'db-diagram' || latest.kind === 'db-diff'
            const initVariant = latest.kind === 'ui-explore' ? 1 : null
            return (
              <div
                key={latest.id}
                role="button"
                tabIndex={0}
                onMouseEnter={() =>
                  prestageArtifactPreview(transport, latest.html, initVariant)
                }
                onClick={() => openDraftViewer(latest.id, initVariant)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    openDraftViewer(latest.id, initVariant)
                  }
                }}
                className="group flex cursor-pointer items-center justify-between gap-2 rounded-md border border-border/70 bg-background/70 px-2 py-1.5 text-left transition-colors hover:border-[#D9531E]/60 hover:bg-accent/40"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'flex size-5 shrink-0 items-center justify-center rounded',
                      isDb ? 'bg-sky-500/15 text-sky-400' : 'bg-[#D9531E]/15 text-[#F97316]'
                    )}
                  >
                    {isDb ? <Database className="size-3" /> : <Layers className="size-3" />}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-[11px] font-medium text-foreground">
                        {latest.title}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1 text-[9px] font-semibold text-muted-foreground">
                        R{latest.roundNumber}
                        {roundCount > 1 ? `/${roundCount}` : ''}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-[9px] text-muted-foreground">
                      <span>{formatDraftAge(latest.updatedAtMs)}</span>
                      {openNotes > 0 ? (
                        <span className="inline-flex items-center gap-0.5 text-[#FDBA74]">
                          <SquareDashedMousePointer className="size-2.5" />
                          {openNotes}
                        </span>
                      ) : null}
                      {latest.sharedTopicId ? (
                        <span className="text-emerald-300">Shared</span>
                      ) : (
                        <span>Private</span>
                      )}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`Delete draft ${latest.title}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    void deleteDraft(latest.id)
                  }}
                  className="shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100 focus:opacity-100"
                >
                  <Trash2 className="size-3" />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
