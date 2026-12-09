import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ChevronRight, Code2, Loader2, SlidersHorizontal, X } from 'lucide-react'
import { cn } from '@/lib/class-names'

export type ParsedMcpServerInput = {
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args: string[]
  url: string | null
}

type AddMcpServerModalProps = {
  open: boolean
  busy: boolean
  error: string | null
  onClearError: () => void
  onClose: () => void
  onAddServers: (servers: ParsedMcpServerInput[]) => Promise<boolean>
}

type McpSheetMode = 'json' | 'manual'

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

const JSON_PLACEHOLDER = `{
  "mcpServers": {
    "harpia": {
      "command": "harpia",
      "args": ["mcp", "serve"]
    }
  }
}`

function toParsedServer(
  name: string,
  raw: Record<string, unknown>
): ParsedMcpServerInput | null {
  const url =
    typeof raw.url === 'string' && raw.url.trim()
      ? raw.url.trim()
      : typeof raw.serverUrl === 'string' && raw.serverUrl.trim()
        ? raw.serverUrl.trim()
        : null
  const command =
    typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : null
  const args = Array.isArray(raw.args)
    ? raw.args.filter((a): a is string => typeof a === 'string' && a.length > 0)
    : []

  if (!url && !command) return null
  const transport: 'stdio' | 'http' = url && !command ? 'http' : 'stdio'
  return {
    name: name.trim(),
    transport,
    command: transport === 'stdio' ? command : null,
    args: transport === 'stdio' ? args : [],
    url: transport === 'http' ? url : null
  }
}

export function parseMcpJsonConfig(rawText: string): {
  servers: ParsedMcpServerInput[]
  error: string | null
} {
  const trimmed = rawText.trim()
  if (!trimmed) return { servers: [], error: null }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { servers: [], error: 'Invalid JSON syntax.' }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { servers: [], error: 'Expected a JSON object with mcpServers.' }
  }

  const root = parsed as Record<string, unknown>

  // Format 1: { "mcpServers": { ... } } or { "mcp": { ... } }
  const wrapped =
    (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : null) ??
    (root.mcp && typeof root.mcp === 'object' && !Array.isArray(root.mcp)
      ? (root.mcp as Record<string, unknown>)
      : null)

  if (wrapped) {
    const list: ParsedMcpServerInput[] = []
    for (const [name, cfg] of Object.entries(wrapped)) {
      if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
        const item = toParsedServer(name, cfg as Record<string, unknown>)
        if (item && item.name) list.push(item)
      }
    }
    return list.length > 0
      ? { servers: list, error: null }
      : { servers: [], error: 'No valid MCP servers found in mcpServers.' }
  }

  // Format 2: single server object { "command": "...", "args": [...] } or { "url": "..." }
  if (typeof root.command === 'string' || typeof root.url === 'string' || typeof root.serverUrl === 'string') {
    const inferredName =
      typeof root.name === 'string' && root.name.trim()
        ? root.name.trim()
        : typeof root.command === 'string'
          ? root.command.trim().split('/').pop() || 'custom-mcp'
          : 'custom-mcp'
    const single = toParsedServer(inferredName, root)
    return single
      ? { servers: [single], error: null }
      : { servers: [], error: 'Provide a command or server URL.' }
  }

  // Format 3: bare map { "github": { "command": "npx", "args": [...] } }
  const directList: ParsedMcpServerInput[] = []
  for (const [name, cfg] of Object.entries(root)) {
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
      const item = toParsedServer(name, cfg as Record<string, unknown>)
      if (item && item.name) directList.push(item)
    }
  }
  if (directList.length > 0) {
    return { servers: directList, error: null }
  }

  return { servers: [], error: 'Expected { "mcpServers": { "name": { "command": "..." } } }.' }
}

function splitCommandLine(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) {
    tokens.push(current)
  }
  return tokens
}

export function AddMcpServerModal({
  open,
  busy,
  error,
  onClearError,
  onClose,
  onAddServers
}: AddMcpServerModalProps): React.JSX.Element | null {
  const [selected, setSelected] = useState<McpSheetMode>('json')
  const [jsonText, setJsonText] = useState('')
  const [name, setName] = useState('')
  const [endpoint, setEndpoint] = useState('')

  const panelRef = useRef<HTMLDivElement>(null)
  const jsonRef = useRef<HTMLTextAreaElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (open) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      setSelected('json')
      setJsonText('')
      setName('')
      setEndpoint('')
      return
    }
    const prev = previousFocusRef.current
    previousFocusRef.current = null
    if (prev && prev.isConnected) {
      prev.focus()
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    if (selected === 'json') {
      jsonRef.current?.focus()
    } else {
      nameRef.current?.focus()
    }
  }, [open, selected])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        onClearError()
        onClose()
        return
      }
      if (e.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !panelRef.current.contains(document.activeElement)
          ) {
            e.preventDefault()
            last.focus()
          }
        } else if (
          document.activeElement === last ||
          !panelRef.current.contains(document.activeElement)
        ) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClearError, onClose, open])

  const parsedJson = useMemo(() => parseMcpJsonConfig(jsonText), [jsonText])

  if (!open) return null

  const handleClose = () => {
    if (busy) return
    onClearError()
    onClose()
  }

  const handleSelectMode = (next: McpSheetMode) => {
    if (busy) return
    if (error) onClearError()
    setSelected(next)
  }

  const handleJsonSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || parsedJson.servers.length === 0) return
    const ok = await onAddServers(parsedJson.servers)
    if (ok) {
      onClose()
    }
  }

  const trimmedEndpoint = endpoint.trim()
  const detectedTransport: 'http' | 'stdio' | null = !trimmedEndpoint
    ? null
    : /^https?:\/\//i.test(trimmedEndpoint)
      ? 'http'
      : 'stdio'

  const manualValid = name.trim().length > 0 && trimmedEndpoint.length > 0

  const handleManualSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !manualValid || !detectedTransport) return
    const tokens = detectedTransport === 'stdio' ? splitCommandLine(trimmedEndpoint) : []
    const ok = await onAddServers([
      {
        name: name.trim(),
        transport: detectedTransport,
        command: detectedTransport === 'stdio' ? (tokens[0] ?? null) : null,
        args: detectedTransport === 'stdio' ? tokens.slice(1) : [],
        url: detectedTransport === 'http' ? trimmedEndpoint : null
      }
    ])
    if (ok) {
      onClose()
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-mcp-modal-title"
      aria-describedby="add-mcp-modal-subtitle"
      className="harpia-approval-backdrop-motion fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleClose()
        }
      }}
    >
      <div
        ref={panelRef}
        className="harpia-approval-modal-motion w-full max-w-[540px] rounded-xl border border-border bg-card shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
          <div className="space-y-0.5">
            <h2 id="add-mcp-modal-title" className="text-[15px] font-semibold text-foreground">
              Add MCP server
            </h2>
            <p id="add-mcp-modal-subtitle" className="text-xs text-muted-foreground">
              Paste a JSON snippet or enter server fields manually.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleClose}
            aria-label="Close modal"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none motion-safe:transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        {/* Focused Sheet: 2 vertical cards */}
        <div className="space-y-2 px-5 pb-5">
          {/* Card 1: Paste JSON config */}
          <div
            className={cn(
              'overflow-hidden rounded-lg border bg-background/80 motion-safe:transition-colors',
              selected === 'json' ? 'border-harpia-rust-ring' : 'border-border'
            )}
          >
            <button
              type="button"
              disabled={busy}
              aria-expanded={selected === 'json'}
              aria-controls="add-mcp-json-panel"
              onClick={() => handleSelectMode('json')}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-harpia-rust-ring disabled:opacity-60"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-harpia-rust-ink">
                  <Code2 className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-foreground">Paste JSON config</div>
                  <div className="text-[11px] text-muted-foreground">
                    Paste mcpServers JSON directly from any README
                  </div>
                </div>
              </div>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  selected === 'json' && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {selected === 'json' ? (
              <form
                id="add-mcp-json-panel"
                onSubmit={(e) => void handleJsonSubmit(e)}
                className="space-y-3 border-t border-border/70 px-3.5 pb-3.5 pt-3"
              >
                <textarea
                  ref={jsonRef}
                  rows={7}
                  value={jsonText}
                  aria-label="MCP server JSON configuration"
                  aria-invalid={Boolean(parsedJson.error || error)}
                  onChange={(e) => {
                    setJsonText(e.target.value)
                    if (error) onClearError()
                  }}
                  placeholder={JSON_PLACEHOLDER}
                  className="w-full resize-y rounded-md border border-border bg-card px-3 py-2 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground outline-none focus:border-harpia-rust-ring focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                />

                {parsedJson.error ? (
                  <p role="alert" className="text-xs text-destructive">
                    {parsedJson.error}
                  </p>
                ) : null}

                {error ? (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {error}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {parsedJson.servers.length > 0 ? (
                      parsedJson.servers.map((srv) => (
                        <span
                          key={srv.name}
                          className="rounded-md border border-harpia-rust-ring bg-harpia-rust-soft px-2 py-0.5 font-mono text-[10px] font-medium text-harpia-rust-ink"
                        >
                          {srv.name} · {srv.transport.toUpperCase()}
                        </span>
                      ))
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        Supports one or multiple servers at once.
                      </span>
                    )}
                  </div>

                  <button
                    type="submit"
                    disabled={busy || parsedJson.servers.length === 0}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                  >
                    {busy ? (
                      <Loader2
                        className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>
                      {busy
                        ? 'Adding…'
                        : parsedJson.servers.length > 1
                          ? `Add ${parsedJson.servers.length} servers`
                          : 'Add server'}
                    </span>
                  </button>
                </div>
              </form>
            ) : null}
          </div>

          {/* Card 2: Manual setup */}
          <div
            className={cn(
              'overflow-hidden rounded-lg border bg-background/80 motion-safe:transition-colors',
              selected === 'manual' ? 'border-harpia-rust-ring' : 'border-border'
            )}
          >
            <button
              type="button"
              disabled={busy}
              aria-expanded={selected === 'manual'}
              aria-controls="add-mcp-manual-panel"
              onClick={() => handleSelectMode('manual')}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-harpia-rust-ring disabled:opacity-60"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-harpia-rust-ink">
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-foreground">Manual setup</div>
                  <div className="text-[11px] text-muted-foreground">
                    Enter a name and a command or server URL
                  </div>
                </div>
              </div>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  selected === 'manual' && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {selected === 'manual' ? (
              <form
                id="add-mcp-manual-panel"
                onSubmit={(e) => void handleManualSubmit(e)}
                className="space-y-3 border-t border-border/70 px-3.5 pb-3.5 pt-3"
              >
                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-foreground">Server name</span>
                  <input
                    ref={nameRef}
                    type="text"
                    required
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value)
                      if (error) onClearError()
                    }}
                    placeholder="e.g. github or linear"
                    className="h-9 w-full rounded-md border border-border bg-card px-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-harpia-rust-ring focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                  />
                </label>

                <label className="block space-y-1 text-xs">
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">Command or URL</span>
                    {detectedTransport ? (
                      <span className="rounded-md border border-harpia-rust-ring bg-harpia-rust-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-harpia-rust-ink">
                        {detectedTransport === 'http' ? 'Remote URL · HTTP' : 'Local CLI · STDIO'}
                      </span>
                    ) : null}
                  </span>
                  <input
                    type="text"
                    required
                    value={endpoint}
                    onChange={(e) => {
                      setEndpoint(e.target.value)
                      if (error) onClearError()
                    }}
                    placeholder="npx -y @modelcontextprotocol/server-github  or  https://mcp.linear.app/mcp"
                    className="h-9 w-full rounded-md border border-border bg-card px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-harpia-rust-ring focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                  />
                </label>

                {error ? (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {error}
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-muted-foreground">
                    Transport is detected automatically.
                  </span>
                  <button
                    type="submit"
                    disabled={busy || !manualValid}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                  >
                    {busy ? (
                      <Loader2
                        className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>{busy ? 'Saving…' : 'Save server'}</span>
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
