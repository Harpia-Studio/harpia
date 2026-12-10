import type {
  CollabAnnotationRecord,
  CollabDecisionOptionInput,
  CollabDecisionRecord,
  HarpiaTransport
} from '@harpia/protocol'

const MAX_DETECTED_VARIANTS = 6

/**
 * Extracts divergent design direction labels from a `/ui-explore` HTML prototype
 * so sharing it to a Team Topic (or opening it in the Private Design Studio) can
 * pre-populate interactive variant switchers and decision options.
 */
export function extractUiExploreVariants(
  html: string,
  options?: { includeBaseline?: boolean }
): CollabDecisionOptionInput[] {
  const includeBaseline = Boolean(options?.includeBaseline)
  const found: CollabDecisionOptionInput[] = []
  const seenLabels = new Set<string>()
  const seenIndices = new Set<number>()

  const pushOption = (label: string, variantIndex: number, description?: string): void => {
    if (!includeBaseline && variantIndex === 0) return
    if (seenIndices.has(variantIndex)) return
    const clean = label
      .replace(/<[^>]+>/g, '')
      .replace(/^\d+\s*[.:-]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean || clean.length > 120) return
    const key = clean.toLowerCase()
    if (seenLabels.has(key)) return
    seenLabels.add(key)
    seenIndices.add(variantIndex)
    found.push({
      id: `variant-${variantIndex}`,
      label: clean,
      description: description?.trim() || null,
      variantIndex
    })
  }

  // Pattern 0 (Canonical): Harpia's embedded JSON source manifest (zero false positives on bundled React JS).
  const manifestMarker = '<script type="application/json" id="harpia-source-manifest">'
  const manifestStart = html.indexOf(manifestMarker)
  if (manifestStart !== -1) {
    const bodyStart = manifestStart + manifestMarker.length
    const bodyEnd = html.indexOf('</script>', bodyStart)
    if (bodyEnd !== -1) {
      try {
        const parsed = JSON.parse(html.slice(bodyStart, bodyEnd)) as {
          hasBaseline?: boolean
          variants?: Array<{
            index?: number
            variantIndex?: number
            name?: string
            label?: string
            description?: string | null
          }>
        }
        if (Array.isArray(parsed.variants) && parsed.variants.length > 0) {
          if (includeBaseline && parsed.hasBaseline) {
            pushOption('Current (Baseline)', 0, 'Unmodified production baseline')
          }
          parsed.variants.forEach((v, idx) => {
            const rawIdx =
              typeof v.index === 'number'
                ? v.index
                : typeof v.variantIndex === 'number'
                  ? v.variantIndex
                  : idx + 1
            const name = v.name ?? v.label ?? `Direction ${rawIdx}`
            pushOption(name, rawIdx, v.description ?? undefined)
          })
          if (found.length >= 1) {
            return found
          }
        }
      } catch {
        // Fall through to HTML attribute heuristics.
      }
    }
  }

  // Pattern 1: buttons with data-variant="0|1|2" or data-v="1|2" (explicit switcher UI).
  const btnRegex = /<button[^>]*data-(?:variant|v)=["'](\d+)["'][^>]*>([\s\S]*?)<\/button>/gi
  let match: RegExpExecArray | null
  while ((match = btnRegex.exec(html)) !== null && found.length < MAX_DETECTED_VARIANTS + 1) {
    const num = Number.parseInt(match[1], 10)
    if (Number.isFinite(num) && num >= 0) {
      pushOption(match[2], num)
    }
  }
  if (found.length >= 2) {
    return found
  }

  // Pattern 2: data-variant-name / data-variant-label attributes.
  found.length = 0
  seenLabels.clear()
  seenIndices.clear()
  const dataLabelRegex = /data-variant(?:-(?:name|label|title))?=["']([^"']{2,100})["']/gi
  let idx = 1
  while ((match = dataLabelRegex.exec(html)) !== null && found.length < MAX_DETECTED_VARIANTS) {
    const candidate = match[1].trim()
    if (!/^\d+$/.test(candidate)) {
      pushOption(candidate, idx)
      idx += 1
    }
  }
  if (found.length >= 2) {
    return found
  }

  // Only run loose JS heuristics on non-bundled small/hand-authored explore artifacts (never on ui-show).
  const head = html.length > 1024 ? html.slice(0, 1024) : html
  if (head.includes('data-harpia-artifact="ui-show"')) {
    return []
  }

  // Pattern 3: JS array objects like { id: 1, name: "Dense Command", desc: "..." }
  found.length = 0
  seenLabels.clear()
  seenIndices.clear()
  const jsObjRegex =
    /\{\s*(?:[a-zA-Z_$][\w$]*\s*:\s*[^,}]+,\s*)*?(?:name|title|label)\s*:\s*['"]([^'"]{3,90})['"](?:\s*,\s*(?:desc|description|subtitle)\s*:\s*['"]([^'"]{3,160})['"])?/g
  idx = 1
  while ((match = jsObjRegex.exec(html)) !== null && found.length < MAX_DETECTED_VARIANTS) {
    pushOption(match[1], idx, match[2])
    idx += 1
  }
  if (found.length >= 2) {
    return found
  }

  // Pattern 4: Detect generic /ui-explore switcher cues and offer 3 default directions
  const looksLikeExplore =
    /data-variant|\?v=1|ui-explore|picker-btn/i.test(html)
  if (looksLikeExplore) {
    return [
      { id: 'variant-1', label: 'Direction 1', description: null, variantIndex: 1 },
      { id: 'variant-2', label: 'Direction 2', description: null, variantIndex: 2 },
      { id: 'variant-3', label: 'Direction 3', description: null, variantIndex: 3 }
    ]
  }

  return []
}

export type StudioArtifactKind = 'db-diff' | 'db-diagram' | 'ui-explore' | 'ui-show' | 'generic'

export function detectStudioArtifactKind(html?: string | null): StudioArtifactKind {
  if (!html) return 'generic'
  // Attribute always lives on the root <html> tag; inspect only the leading slice instead of 500KB+.
  const head = html.length > 1024 ? html.slice(0, 1024) : html
  if (head.includes('data-harpia-artifact="db-diagram"')) {
    return head.includes('data-db-mode="diff"') ? 'db-diff' : 'db-diagram'
  }
  if (head.includes('data-harpia-artifact="ui-explore"')) {
    return 'ui-explore'
  }
  if (head.includes('data-harpia-artifact="ui-show"')) {
    return 'ui-show'
  }
  return 'generic'
}

/**
 * Generates a random per-mount token so postMessage events from the sandboxed
 * artifact iframe can be authenticated before updating viewer state.
 */
export function generateBridgeToken(): string {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

let sessionBridgeToken: string | null = null

export function getSessionBridgeToken(): string {
  if (!sessionBridgeToken) {
    sessionBridgeToken = generateBridgeToken()
  }
  return sessionBridgeToken
}

const PREVIEW_CACHE_MAX = 32
const stagedPreviewCache = new Map<string, string>()
const stagingPreviewInFlight = new Map<string, Promise<string | null>>()

function computePreviewCacheKey(html: string): string {
  // Fast FNV-1a 64-bit-ish dual-32 hash over length + sampled head/mid/tail + stride.
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  const len = html.length
  const step = len > 8192 ? Math.max(1, Math.floor(len / 2048)) : 1
  for (let i = 0; i < len; i += step) {
    const c = html.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
  }
  // Also always fold the last 256 chars so tail differences (tokens/scripts) never collide.
  const tailStart = Math.max(0, len - 256)
  for (let i = tailStart; i < len; i += 1) {
    const c = html.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c, 0xc2b2ae35)
  }
  return `${len}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`
}

export function getCachedStagedPreviewUrl(html: string): string | null {
  if (!html) return null
  const key = computePreviewCacheKey(html)
  const hit = stagedPreviewCache.get(key)
  if (!hit) return null
  // Promote to MRU.
  stagedPreviewCache.delete(key)
  stagedPreviewCache.set(key, hit)
  return hit
}

export async function stagePreviewHtmlCached(
  transport: HarpiaTransport | null,
  html: string
): Promise<string | null> {
  if (!html || !transport) return null
  const key = computePreviewCacheKey(html)
  const cached = stagedPreviewCache.get(key)
  if (cached) {
    stagedPreviewCache.delete(key)
    stagedPreviewCache.set(key, cached)
    return cached
  }
  const existing = stagingPreviewInFlight.get(key)
  if (existing) return existing

  const promise = transport
    .call<{ token: string; url: string | null }>('studio.preview.stage', { html })
    .then((res) => {
      const url = res?.url ?? null
      if (url) {
        stagedPreviewCache.set(key, url)
        while (stagedPreviewCache.size > PREVIEW_CACHE_MAX) {
          const oldest = stagedPreviewCache.keys().next().value
          if (oldest === undefined) break
          stagedPreviewCache.delete(oldest)
        }
      }
      return url
    })
    .catch(() => null)
    .finally(() => {
      stagingPreviewInFlight.delete(key)
    })

  stagingPreviewInFlight.set(key, promise)
  return promise
}

export function prestageArtifactPreview(
  transport: HarpiaTransport | null,
  rawHtml: string | null | undefined,
  initialVariant?: number | null
): void {
  if (!transport || !rawHtml) return
  const kind = detectStudioArtifactKind(rawHtml)
  const effectiveInit = kind === 'ui-explore' ? (initialVariant ?? 1) : null
  const bridged = withInteractiveVariantBridge(rawHtml, effectiveInit, getSessionBridgeToken())
  if (getCachedStagedPreviewUrl(bridged)) return
  void stagePreviewHtmlCached(transport, bridged)
}

export function getDistinctVariantOptions<T extends { variantIndex?: number | null }>(
  options?: T[] | null
): T[] {
  if (!options || options.length === 0) return []
  const byIdx = new Map<number, T>()
  for (const opt of options) {
    if (typeof opt.variantIndex === 'number' && Number.isInteger(opt.variantIndex)) {
      if (!byIdx.has(opt.variantIndex)) {
        byIdx.set(opt.variantIndex, opt)
      }
    }
  }
  return byIdx.size >= 2 ? Array.from(byIdx.values()) : []
}

/**
 * Appends a lightweight, token-authenticated postMessage bridge inside sandboxed HTML
 * preview srcdoc:
 * - Exposes `window.__HARPIA_BRIDGE_TOKEN__` and captures uncaught runtime errors
 * - Syncs `/ui-explore` variants bidirectionally (`1-N` buttons & keyboard shortcuts)
 * - Supports `harpia:inspect-rect` so dragging a selection box or dropping a pin captures
 *   the underlying DOM element tag, compact selector, and text snippet for AI consumption.
 */
export function withInteractiveVariantBridge(
  html: string,
  initialVariant?: number | null,
  bridgeToken?: string | null
): string {
  const safeInit =
    typeof initialVariant === 'number' && Number.isInteger(initialVariant) && initialVariant > 0
      ? initialVariant
      : 0
  const safeToken = (bridgeToken ?? '').replace(/[^a-fA-F0-9_-]/g, '').slice(0, 64)

  const earlyHeadScript = `<script>(function(){var TOKEN=${JSON.stringify(safeToken)};window.__HARPIA_BRIDGE_TOKEN__=TOKEN;window.addEventListener('error',function(e){try{window.parent.postMessage({type:'harpia:artifact-error',bridgeToken:TOKEN,message:String(e&&e.message||'Script error'),line:Number(e&&e.lineno||0)},'*');}catch(_){}});window.addEventListener('unhandledrejection',function(e){try{var r=e&&e.reason;window.parent.postMessage({type:'harpia:artifact-error',bridgeToken:TOKEN,message:String(r&&r.message?r.message:r||'Unhandled promise rejection'),line:0},'*');}catch(_){}});})();</script>`

  const bridge = `<script>(function(){var TOKEN=${JSON.stringify(safeToken)};var currentVariant=${safeInit};function buildSelector(el){if(!el||!el.tagName)return null;var colRow=el.closest?el.closest('[data-column]'):null;if(colRow){var dt=colRow.getAttribute('data-table');var dc=colRow.getAttribute('data-column');if(dt&&dc)return 'table:'+dt+'.'+dc;}var tbl=el.closest?el.closest('[data-table]'):null;if(tbl){var tn=tbl.getAttribute('data-table');if(tn)return 'table:'+tn;}var parts=[];var node=el;for(var d=0;d<5&&node&&node.nodeType===1;d++){var tag=node.tagName.toLowerCase();if(tag==='html'||tag==='body')break;var seg=tag;var region=node.getAttribute&&node.getAttribute('data-harpia-region');if(region){seg+='[region='+region+']';var srcFile=node.getAttribute('data-harpia-source-file');if(srcFile)seg+='[file='+srcFile+']';parts.unshift(seg);break;}if(node.id&&/^[a-zA-Z0-9_-]{1,40}$/.test(node.id)){seg+='#'+node.id;parts.unshift(seg);break;}if(node.className&&typeof node.className==='string'){var cls=node.className.trim().split(/\\s+/).filter(function(c){return /^[a-zA-Z0-9_-]{1,32}$/.test(c);}).slice(0,2);if(cls.length)seg+='.'+cls.join('.');}parts.unshift(seg);node=node.parentElement;}return parts.join(' > ').slice(0,220)||null;}function extractText(el){if(!el)return null;var colRow=el.closest?el.closest('[data-column]'):null;var target=colRow||el;var txt=(target.innerText||target.getAttribute&&target.getAttribute('aria-label')||target.getAttribute&&target.getAttribute('placeholder')||'').replace(/\\s+/g,' ').trim();return txt?txt.slice(0,180):null;}function selectVariant(n){if(!Number.isFinite(n)||n<0)return;currentVariant=n;var target=document.querySelector('button[data-variant="'+n+'"],button[data-v="'+n+'"],[role="tab"][data-variant="'+n+'"]'+(n>0?',button[data-index="'+(n-1)+'"]':''));if(target&&typeof target.click==='function'){target.click();return;}window.dispatchEvent(new KeyboardEvent('keydown',{key:String(n),code:'Digit'+n,bubbles:true}));}window.addEventListener('message',function(e){if(!e||!e.data||typeof e.data!=='object')return;if(e.data.type==='harpia:select-variant'){selectVariant(Number(e.data.variant));return;}if(e.data.type==='harpia:inspect-rect'){if(document.documentElement&&document.documentElement.getAttribute('data-harpia-artifact')==='ui-explore')return;var cx=Math.max(0,Math.min(window.innerWidth-1,(Number(e.data.xRatio)||0)*window.innerWidth));var cy=Math.max(0,Math.min(window.innerHeight-1,(Number(e.data.yRatio)||0)*window.innerHeight));var el=document.elementFromPoint(cx,cy);window.parent.postMessage({type:'harpia:inspect-result',bridgeToken:TOKEN,reqId:e.data.reqId,domSelector:buildSelector(el),elementTag:el&&el.tagName?el.tagName.toLowerCase():null,elementText:extractText(el),detectedVariant:Number.isFinite(currentVariant)?currentVariant:null},'*');}});document.addEventListener('click',function(e){var btn=e.target&&e.target.closest?e.target.closest('[data-variant],[data-v]'):null;if(btn){var raw=btn.getAttribute('data-variant')||btn.getAttribute('data-v');var n=Number.parseInt(raw||'',10);if(Number.isFinite(n)&&n>=0&&n<=9){currentVariant=n;window.parent.postMessage({type:'harpia:variant-changed',bridgeToken:TOKEN,variant:n},'*');}}},true);window.addEventListener('keydown',function(e){if(e.key>='0'&&e.key<='9'&&!e.metaKey&&!e.ctrlKey&&!e.altKey){var tag=e.target&&e.target.tagName?e.target.tagName.toLowerCase():'';if(tag==='input'||tag==='textarea'||tag==='select')return;var n=Number.parseInt(e.key,10);currentVariant=n;window.parent.postMessage({type:'harpia:variant-changed',bridgeToken:TOKEN,variant:n},'*');}});if(${safeInit}>0){window.addEventListener('load',function(){setTimeout(function(){selectVariant(${safeInit});},60);});}})();</script>`

  let out = html
  // Scan only the leading 4KB for <head> instead of lowercasing the entire multi-hundred-KB document.
  const headProbe = out.length > 4096 ? out.slice(0, 4096) : out
  let openHead = headProbe.toLowerCase().indexOf('<head')
  if (openHead === -1 && out.length > 4096) {
    openHead = out.toLowerCase().indexOf('<head')
  }
  if (openHead !== -1) {
    const headCloseBracket = out.indexOf('>', openHead)
    if (headCloseBracket !== -1) {
      out = `${out.slice(0, headCloseBracket + 1)}${earlyHeadScript}${out.slice(headCloseBracket + 1)}`
    } else {
      out = `${earlyHeadScript}${out}`
    }
  } else {
    out = `${earlyHeadScript}${out}`
  }

  // Scan only the trailing 4KB for </body> instead of lowercasing the full HTML string again.
  const tailOffset = Math.max(0, out.length - 4096)
  const tailLower = out.slice(tailOffset).toLowerCase()
  const relCloseBody = tailLower.lastIndexOf('</body>')
  const closeBody =
    relCloseBody !== -1
      ? tailOffset + relCloseBody
      : tailOffset > 0
        ? out.toLowerCase().lastIndexOf('</body>')
        : -1
  if (closeBody !== -1) {
    return `${out.slice(0, closeBody)}${bridge}${out.slice(closeBody)}`
  }
  return `${out}${bridge}`
}

export function formatAnnotationSummaryLine(ann: CollabAnnotationRecord): string {
  const kind = ann.kind === 'region' ? 'Region' : 'Pin'
  const tags: string[] = [`${kind} #${ann.number}`]
  if (typeof ann.variantIndex === 'number') {
    tags.push(
      ann.variantLabel
        ? `Variant ${ann.variantIndex} (${ann.variantLabel})`
        : `Variant ${ann.variantIndex}`
    )
  }
  if (ann.viewportPreset) {
    tags.push(ann.viewportPreset)
  }
  const xp = Math.round(ann.x * 100)
  const yp = Math.round(ann.y * 100)
  if (ann.kind === 'region' && (ann.width > 0 || ann.height > 0)) {
    const wp = Math.round(ann.width * 100)
    const hp = Math.round(ann.height * 100)
    tags.push(`box x=${xp}% y=${yp}% w=${wp}% h=${hp}%`)
  } else {
    tags.push(`point x=${xp}% y=${yp}%`)
  }
  if (ann.domSelector) {
    tags.push(
      ann.elementText
        ? `element: ${ann.domSelector} "${ann.elementText}"`
        : `element: ${ann.domSelector}`
    )
  } else if (ann.elementText) {
    tags.push(`text: "${ann.elementText}"`)
  }
  if (ann.status === 'resolved') {
    tags.push('RESOLVED')
  }
  return `${ann.number}. [${tags.join(' | ')}] (${ann.authorName}): "${ann.comment.trim()}"`
}

export function formatDesignFeedbackPrompt(args: {
  topicTitle: string
  artifactTitle?: string
  artifactKind?: 'ui' | 'db'
  decision?: CollabDecisionRecord | null
  annotations: CollabAnnotationRecord[]
  mode: 'revise' | 'implement'
  extraDirection?: string
  isPrivateDraft?: boolean
  roundNumber?: number
  sourcePath?: string | null
}): string {
  const {
    topicTitle,
    artifactTitle,
    artifactKind = 'ui',
    decision,
    annotations,
    mode,
    extraDirection,
    isPrivateDraft = false,
    roundNumber,
    sourcePath
  } = args
  const header = isPrivateDraft
    ? artifactKind === 'db'
      ? `[Harpia Design Studio (Private Draft${roundNumber ? ` R${roundNumber}` : ''}) - Database Schema: "${topicTitle}"]`
      : `[Harpia Design Studio (Private Draft${roundNumber ? ` R${roundNumber}` : ''}) - UI Refinement: "${topicTitle}"]`
    : artifactKind === 'db'
      ? `[Harpia Collab Database Schema Feedback - Topic: "${topicTitle}"]`
      : `[Harpia Collab Design Feedback - Topic: "${topicTitle}"]`
  const lines: string[] = [header]
  if (artifactTitle) {
    lines.push(`Artifact: ${artifactTitle}`)
  }
  if (sourcePath) {
    lines.push(`Source artifact path: ${sourcePath}`)
  }
  if (decision) {
    const choice = decision.selectedOptionLabel ?? decision.customAnswer ?? 'Pending'
    const verdict =
      decision.verdict === 'revise'
        ? 'REVISION REQUESTED (Next Design Round)'
        : decision.status === 'answered'
          ? 'APPROVED'
          : 'PENDING'
    lines.push(`Decision: ${decision.question}`)
    lines.push(`Status / Verdict: ${verdict}`)
    lines.push(`Selected direction: ${choice}`)
    if (decision.answeredByName) {
      lines.push(
        `Reviewer: ${decision.answeredByName}${decision.pqSignatureVerified ? ' (PQ Verified: Ed25519 + ML-DSA-87)' : ''}`
      )
    }
    if (decision.comment) {
      lines.push(`Reviewer summary: ${decision.comment}`)
    }
  }

  if (annotations.length > 0) {
    lines.push('')
    lines.push(
      `Spatial Area Feedback (${annotations.length} note${annotations.length === 1 ? '' : 's'}):`
    )
    for (const ann of annotations) {
      lines.push(formatAnnotationSummaryLine(ann))
    }
  }

  if (extraDirection && extraDirection.trim()) {
    lines.push('')
    lines.push(`Owner direction: ${extraDirection.trim()}`)
  }

  lines.push('')
  if (artifactKind === 'db') {
    if (mode === 'revise') {
      lines.push(
        isPrivateDraft
          ? `Action: Stay in private schema draft mode (do NOT pass shareTopicId yet). Update the schema spec addressing every table/column spatial note and owner direction above, regenerate the interactive ERD or Before/After Diff via harpia_studio_db_diagram using the SAME title ("${topicTitle}") so it lands as Round ${(roundNumber ?? 1) + 1} in the Design Studio, and wait for the owner to approve or send to the team.`
          : 'Action: Stay in schema design mode (Harpia native db-diagram). Update the schema spec addressing every table/column spatial note above, regenerate the interactive ERD or Before/After Diff via harpia_studio_db_diagram (do not write final DB migrations yet), and share it back to the Team topic for approval.'
      )
    } else {
      lines.push(
        'Action: Implement the approved database schema changes (entities/models and safe database migrations) addressing every table/column note and risk flag above.'
      )
    }
  } else if (mode === 'revise') {
    lines.push(
      isPrivateDraft
        ? `Action: Stay in private Design Studio draft mode (do NOT pass shareTopicId and do NOT modify production source files on disk yet). Apply ONLY the requested changes in the spatial area notes and owner direction above (preserve untouched regions/components verbatim using fileOverrides in harpia_studio_ui_render_source or baseHtml + allowedRegions + regionPatches in harpia_studio_ui_build_explore), and render Round ${(roundNumber ?? 1) + 1} using the SAME title ("${topicTitle}") so it opens directly inside the owner's Design Studio workbench.`
        : 'Action: Stay in exploration mode (Harpia native ui-explore Round N+1). Generate an updated interactive HTML prototype via harpia_studio_ui_build_explore addressing every spatial area note above (do not modify production code yet), and share it back to the Team topic for final approval.'
    )
  } else {
    lines.push(
      'Action: Implement the approved direction in the real codebase, applying every spatial area note and direction above, then run harpia_studio_ui_lint to verify zero slop/craft errors.'
    )
  }
  return lines.join('\n')
}
