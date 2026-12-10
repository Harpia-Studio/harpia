import type { CollabDecisionOptionInput } from '@harpia/protocol'

const MAX_DETECTED_VARIANTS = 6

/**
 * Extracts divergent design direction labels from a `/ui-explore` HTML prototype
 * so sharing it to a Team Topic can pre-populate interactive decision options.
 */
export function extractUiExploreVariants(html: string): CollabDecisionOptionInput[] {
  const found: CollabDecisionOptionInput[] = []
  const seenLabels = new Set<string>()

  const pushOption = (label: string, variantIndex: number, description?: string): void => {
    const clean = label.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (!clean || clean.length > 120) return
    const key = clean.toLowerCase()
    if (seenLabels.has(key)) return
    seenLabels.add(key)
    found.push({
      id: `variant-${variantIndex}`,
      label: clean,
      description: description?.trim() || null,
      variantIndex
    })
  }

  // Pattern 1: data-variant-name / data-variant-label attributes
  const dataLabelRegex = /data-variant(?:-(?:name|label|title))?=["']([^"']{2,100})["']/gi
  let match: RegExpExecArray | null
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

  // Pattern 2: JS array objects like { id: 1, name: "Dense Command", desc: "..." }
  found.length = 0
  seenLabels.clear()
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

  // Pattern 3: buttons with data-variant="1" or data-v="1"
  found.length = 0
  seenLabels.clear()
  const btnRegex = /<button[^>]*data-(?:variant|v)=["'](\d+)["'][^>]*>([\s\S]*?)<\/button>/gi
  while ((match = btnRegex.exec(html)) !== null && found.length < MAX_DETECTED_VARIANTS) {
    const num = Number.parseInt(match[1], 10)
    if (Number.isFinite(num) && num >= 1) {
      pushOption(match[2], num)
    }
  }
  if (found.length >= 2) {
    return found
  }

  // Pattern 4: Detect generic /ui-explore switcher cues and offer 3 default directions
  const looksLikeExplore =
    /variant|direction|\?v=1|data-variant|switcher/i.test(html) ||
    /addEventListener\(['"]keydown['"]/.test(html)
  if (looksLikeExplore) {
    return [
      { id: 'variant-1', label: 'Direction 1', description: null, variantIndex: 1 },
      { id: 'variant-2', label: 'Direction 2', description: null, variantIndex: 2 },
      { id: 'variant-3', label: 'Direction 3', description: null, variantIndex: 3 }
    ]
  }

  return []
}

/**
 * Appends a lightweight postMessage bridge inside sandboxed HTML preview srcdoc
 * so clicking option 1/2/3 in Harpia's Decision Viewer switches `/ui-explore`
 * variants via both `[data-variant]` controls and numeric keyboard shortcuts.
 */
export function withInteractiveVariantBridge(html: string, initialVariant?: number | null): string {
  const safeInit =
    typeof initialVariant === 'number' && Number.isInteger(initialVariant) && initialVariant > 0
      ? initialVariant
      : 0
  const bridge = `<script>(function(){function selectVariant(n){if(!n)return;var target=document.querySelector('[data-variant="'+n+'"],[data-v="'+n+'"],button[data-index="'+(n-1)+'"]');if(target&&typeof target.click==='function'){target.click();return;}window.dispatchEvent(new KeyboardEvent('keydown',{key:String(n),code:'Digit'+n,bubbles:true}));}window.addEventListener('message',function(e){if(e&&e.data&&e.data.type==='harpia:select-variant'){selectVariant(Number(e.data.variant));}});if(${safeInit}>0){window.addEventListener('load',function(){setTimeout(function(){selectVariant(${safeInit});},60);});}})();</script>`

  const lower = html.toLowerCase()
  const closeBody = lower.lastIndexOf('</body>')
  if (closeBody !== -1) {
    return `${html.slice(0, closeBody)}${bridge}${html.slice(closeBody)}`
  }
  return `${html}${bridge}`
}
