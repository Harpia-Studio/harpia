import { useRef, useState } from 'react'
import {
  FileCode2,
  Film,
  Image as ImageIcon,
  Link2,
  ListChecks,
  Plus,
  Send,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  CollabAttachmentInput,
  CollabDecisionOptionInput,
  CollabTopicRecord,
  TeamMemberRecord
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import { extractUiExploreVariants } from '@/store/collab/ui-explore-parser'

const MAX_HTML_FILE_BYTES = 1_800_000
const MAX_MEDIA_FILE_BYTES = 3_500_000

interface TeamTopicComposerProps {
  topic: CollabTopicRecord
  members: TeamMemberRecord[]
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsText(file)
  })
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('Failed to read media file'))
    reader.readAsDataURL(file)
  })
}

export function TeamTopicComposer({
  topic,
  members
}: TeamTopicComposerProps): React.JSX.Element {
  const sendMessage = useTeamCollabStore((s) => s.sendMessage)

  const [body, setBody] = useState('')
  const [attachments, setAttachments] = useState<CollabAttachmentInput[]>([])
  const [showLinkForm, setShowLinkForm] = useState(false)
  const [linkUrl, setLinkUrl] = useState('')
  const [linkTitle, setLinkTitle] = useState('')

  const [askDecision, setAskDecision] = useState(false)
  const [question, setQuestion] = useState('')
  const [options, setOptions] = useState<CollabDecisionOptionInput[]>([
    { id: 'opt-1', label: 'Direction 1', description: null, variantIndex: 1 },
    { id: 'opt-2', label: 'Direction 2', description: null, variantIndex: 2 },
    { id: 'opt-3', label: 'Direction 3', description: null, variantIndex: 3 }
  ])
  const [assignedMemberId, setAssignedMemberId] = useState<string>(() => {
    const teammate = members.find((m) => !m.isSelf && topic.memberIds.includes(m.id))
    return teammate?.id ?? ''
  })
  const [autoResumeAgent, setAutoResumeAgent] = useState<boolean>(topic.autoResumeAgent)
  const [sending, setSending] = useState(false)

  const htmlInputRef = useRef<HTMLInputElement | null>(null)
  const mediaInputRef = useRef<HTMLInputElement | null>(null)

  const topicTeammates = members.filter((m) => !m.isSelf && topic.memberIds.includes(m.id))

  const handleHtmlOrFilePick = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.size > MAX_HTML_FILE_BYTES) {
      toast.error('File exceeds the 1.8 MB inline attachment cap')
      return
    }
    try {
      const text = await readFileAsText(file)
      const lower = file.name.toLowerCase()
      const isHtml = lower.endsWith('.html') || lower.endsWith('.htm') || file.type === 'text/html'
      const isMd = lower.endsWith('.md') || lower.endsWith('.markdown')
      const kind = isHtml ? 'html-artifact' : isMd ? 'markdown-artifact' : 'file'

      setAttachments((prev) => [
        ...prev,
        {
          kind,
          title: file.name,
          mimeType: file.type || (isHtml ? 'text/html' : 'text/plain'),
          url: null,
          artifactId: null,
          content: text,
          sourcePath: file.name
        }
      ])

      if (isHtml) {
        const detected = extractUiExploreVariants(text)
        if (detected.length >= 2) {
          setOptions(detected)
          setAskDecision(true)
          if (!question.trim()) {
            setQuestion(`Which design direction from ${file.name} should we build?`)
          }
          toast.success(`Detected ${detected.length} UI directions from ${file.name}`)
        } else {
          setOptions([
            {
              id: 'approve',
              label: 'Looks great (Approve)',
              description: 'Ready to implement as shown',
              variantIndex: null
            },
            {
              id: 'revise',
              label: 'Needs changes (see area notes)',
              description: 'Iterate based on spatial area feedback',
              variantIndex: null
            }
          ])
          setAskDecision(true)
          if (!question.trim()) {
            setQuestion(`Review ${file.name} - approve or request changes with area notes?`)
          }
          toast.success(`Attached interactive HTML preview ${file.name}`)
        }
      }
    } catch {
      toast.error('Could not read selected file')
    }
  }

  const handleMediaPick = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.size > MAX_MEDIA_FILE_BYTES) {
      toast.error('Media file exceeds the 3.5 MB inline cap (use a Link attachment for large videos)')
      return
    }
    const isVideo = file.type.startsWith('video/')
    const isImage = file.type.startsWith('image/') && !file.type.includes('svg')
    if (!isVideo && !isImage) {
      toast.error('Supported media: PNG, JPG, WebP, GIF, MP4, WebM, OGG')
      return
    }
    try {
      const dataUrl = await readFileAsDataUrl(file)
      setAttachments((prev) => [
        ...prev,
        {
          kind: isVideo ? 'video' : 'image',
          title: file.name,
          mimeType: file.type,
          url: null,
          artifactId: null,
          content: dataUrl,
          sourcePath: file.name
        }
      ])
    } catch {
      toast.error('Could not read media file')
    }
  }

  const handleAddLink = (): void => {
    const trimmedUrl = linkUrl.trim()
    if (!trimmedUrl.startsWith('http://') && !trimmedUrl.startsWith('https://')) {
      toast.error('Link URL must start with http:// or https://')
      return
    }
    setAttachments((prev) => [
      ...prev,
      {
        kind: 'link',
        title: linkTitle.trim() || trimmedUrl,
        mimeType: null,
        url: trimmedUrl,
        artifactId: null,
        content: null,
        sourcePath: null
      }
    ])
    setLinkUrl('')
    setLinkTitle('')
    setShowLinkForm(false)
  }

  const handleSend = async (): Promise<void> => {
    const cleanOptions = options
      .map((o, idx) => ({
        id: o.id ?? `opt-${idx + 1}`,
        label: o.label.trim(),
        description: o.description?.trim() || null,
        variantIndex: o.variantIndex ?? idx + 1
      }))
      .filter((o) => o.label.length > 0)

    if (askDecision) {
      if (!question.trim()) {
        toast.error('Enter a decision question')
        return
      }
      if (cleanOptions.length < 1) {
        toast.error('Add at least one option')
        return
      }
    } else if (!body.trim() && attachments.length === 0) {
      return
    }

    setSending(true)
    try {
      await sendMessage({
        topicId: topic.id,
        senderKind: 'human',
        senderMemberId: null,
        senderName: null,
        sourceSessionId: topic.linkedSessionId,
        body: body.trim(),
        attachments,
        decision: askDecision
          ? {
              question: question.trim(),
              options: cleanOptions,
              allowCustomAnswer: true,
              assignedMemberIds: assignedMemberId ? [assignedMemberId] : [],
              linkedSessionId: topic.linkedSessionId,
              autoResumeAgent
            }
          : null
      })
      setBody('')
      setAttachments([])
      setAskDecision(false)
      setQuestion('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send message')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="shrink-0 border-t border-border bg-background/95 p-2.5">
      <input
        ref={htmlInputRef}
        type="file"
        accept=".html,.htm,.md,.markdown,.txt,.json"
        className="hidden"
        onChange={(e) => void handleHtmlOrFilePick(e)}
      />
      <input
        ref={mediaInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/ogg"
        className="hidden"
        onChange={(e) => void handleMediaPick(e)}
      />

      {attachments.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {attachments.map((att, idx) => (
            <span
              key={`${att.title}-${idx}`}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-foreground"
            >
              {att.kind === 'html-artifact' ? (
                <FileCode2 className="size-3 shrink-0 text-[#D9531E]" />
              ) : att.kind === 'image' ? (
                <ImageIcon className="size-3 shrink-0 text-sky-400" />
              ) : att.kind === 'video' ? (
                <Film className="size-3 shrink-0 text-violet-400" />
              ) : (
                <Link2 className="size-3 shrink-0 text-emerald-400" />
              )}
              <span className="truncate max-w-[140px]">{att.title}</span>
              <button
                type="button"
                aria-label={`Remove ${att.title}`}
                onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {showLinkForm ? (
        <div className="mb-2 flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">Attach link</span>
            <button
              type="button"
              onClick={() => setShowLinkForm(false)}
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <input
            type="url"
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            placeholder="https://..."
            className="w-full rounded border border-border bg-background px-2 py-1 text-xs focus:border-[#D9531E] focus:outline-none"
          />
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={linkTitle}
              onChange={(e) => setLinkTitle(e.target.value)}
              placeholder="Label (optional)"
              className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-xs focus:border-[#D9531E] focus:outline-none"
            />
            <button
              type="button"
              onClick={handleAddLink}
              className="rounded bg-[#D9531E] px-2.5 py-1 text-[11px] font-semibold text-white"
            >
              Add
            </button>
          </div>
        </div>
      ) : null}

      {askDecision ? (
        <div className="mb-2 flex flex-col gap-2 rounded-lg border border-[#D9531E]/40 bg-[#D9531E]/[0.06] p-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#F97316]">
              <ListChecks className="size-3.5" />
              Ask Decision
            </span>
            <button
              type="button"
              onClick={() => setAskDecision(false)}
              aria-label="Close decision builder"
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>

          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="e.g. Which dashboard direction should we build?"
            className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
          />

          <div className="flex flex-col gap-1">
            {options.map((opt, idx) => (
              <div key={opt.id ?? idx} className="flex items-center gap-1">
                <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted text-[10px] font-semibold text-muted-foreground">
                  {idx + 1}
                </span>
                <input
                  type="text"
                  value={opt.label}
                  onChange={(e) =>
                    setOptions((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, label: e.target.value } : item
                      )
                    )
                  }
                  placeholder={`Option ${idx + 1}`}
                  className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-xs focus:border-[#D9531E] focus:outline-none"
                />
                {options.length > 1 ? (
                  <button
                    type="button"
                    aria-label="Remove option"
                    onClick={() => setOptions((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3" />
                  </button>
                ) : null}
              </div>
            ))}
            {options.length < 8 ? (
              <button
                type="button"
                onClick={() =>
                  setOptions((prev) => [
                    ...prev,
                    {
                      id: `opt-${prev.length + 1}`,
                      label: `Direction ${prev.length + 1}`,
                      description: null,
                      variantIndex: prev.length + 1
                    }
                  ])
                }
                className="inline-flex w-fit items-center gap-1 pt-0.5 text-[11px] text-muted-foreground hover:text-foreground"
              >
                <Plus className="size-3" />
                Add option
              </button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            {topicTeammates.length > 0 ? (
              <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>Ask</span>
                <select
                  value={assignedMemberId}
                  onChange={(e) => setAssignedMemberId(e.target.value)}
                  className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground focus:border-[#D9531E] focus:outline-none"
                >
                  <option value="">Anyone in topic</option>
                  {topicTeammates.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="text-[11px] text-muted-foreground">Open to any topic member</span>
            )}

            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                checked={autoResumeAgent}
                onChange={(e) => setAutoResumeAgent(e.target.checked)}
                className="accent-[#D9531E]"
              />
              <Sparkles className="size-3 text-[#F97316]" />
              <span>Auto-resume AI</span>
            </label>
          </div>
        </div>
      ) : null}

      <div className="rounded-lg border border-border bg-muted/20 focus-within:border-[#D9531E]/70">
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void handleSend()
            }
          }}
          rows={2}
          placeholder={`Message #${topic.title}...`}
          className="w-full resize-none bg-transparent px-2.5 pt-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <div className="flex items-center justify-between gap-1 px-1.5 pb-1.5">
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => htmlInputRef.current?.click()}
              title="Attach HTML artifact or file (/ui-explore)"
              className="flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <FileCode2 className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => mediaInputRef.current?.click()}
              title="Attach image or video"
              className="flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ImageIcon className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowLinkForm((v) => !v)}
              title="Attach link"
              className={cn(
                'flex size-6 items-center justify-center rounded transition-colors',
                showLinkForm
                  ? 'bg-accent text-foreground'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              <Link2 className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setAskDecision((v) => !v)}
              title="Attach an interactive decision question"
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium transition-colors',
                askDecision
                  ? 'bg-[#D9531E]/20 text-[#F97316]'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              <ListChecks className="size-3.5" />
              <span>Decision</span>
            </button>
          </div>

          <button
            type="button"
            disabled={sending || (!body.trim() && attachments.length === 0 && !askDecision)}
            onClick={() => void handleSend()}
            aria-label="Send message"
            className="inline-flex h-6 items-center gap-1 rounded-md bg-[#D9531E] px-2.5 text-[11px] font-semibold text-white transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Send className="size-3" />
            <span>{sending ? '...' : 'Send'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
