/**
 * Self-contained CAD Blueprint boot splash generator for Harpia Studio.
 *
 * Renders directly from the canonical `MARK_SHAPES` geometry so the splash stays
 * in sync with the brand mark with zero duplicated coordinates and runs at frame 0
 * (pure inline HTML + SVG + CSS, 100% GPU compositor, zero JS animation loops).
 */

import { MARK_SHAPES, type AnatomyGroup, type FacetRole } from './mark.ts'
import { BRAND_COLORS } from './tokens.ts'

export const BOOT_SPLASH_ELEMENT_ID = 'harpia-boot-splash'
export const BOOT_SPLASH_STYLE_ID = 'harpia-boot-splash-style'
export const BOOT_SPLASH_SCRIPT_ID = 'harpia-boot-splash-theme'
export const BOOT_THEME_STORAGE_KEY = 'harpia.bootTheme.v1'

const GROUP_STAGGER_ORDER: Record<AnatomyGroup, number> = {
  crown: 0,
  beak: 1,
  eyes: 2,
  cheeks: 3,
  crest: 4,
  beard: 5,
}

const ROLE_FILL: Record<FacetRole, string> = {
  primary: `var(--hb-primary, ${BRAND_COLORS.white})`,
  secondary: `var(--hb-secondary, ${BRAND_COLORS.silver})`,
  accent: `var(--hb-accent, ${BRAND_COLORS.rustOrange})`,
}

const ROLE_STROKE: Record<FacetRole, string> = {
  primary: 'var(--hb-primary-stroke, #E6EAF0)',
  secondary: 'var(--hb-secondary-stroke, #7C8594)',
  accent: `var(--hb-accent, ${BRAND_COLORS.rustOrange})`,
}

function renderBlueprintFacets(): string {
  return MARK_SHAPES.map((shape) => {
    const isAccent = shape.role === 'accent'
    const delayMs = GROUP_STAGGER_ORDER[shape.group] * 60 + (isAccent ? 170 : 0)
    const fill = ROLE_FILL[shape.role]
    const stroke = ROLE_STROKE[shape.role]
    const style = `--d:${delayMs}ms;fill:${fill};stroke:${stroke};`

    if (shape.kind === 'polygon') {
      const points = shape.points.map((pt) => `${pt[0]},${pt[1]}`).join(' ')
      return `<polygon class="hb-facet" style="${style}" points="${points}" />`
    }

    const fillRule = shape.fillRule ? ` fill-rule="${shape.fillRule}"` : ''
    return `<path class="hb-facet" style="${style}" d="${shape.d}"${fillRule} />`
  }).join('')
}

export function renderBootSplashStyles(): string {
  return `<style id="${BOOT_SPLASH_STYLE_ID}">
html, body {
  background: transparent;
  margin: 0;
}
#${BOOT_SPLASH_ELEMENT_ID} {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  border-radius: 12px;
  border: 1px solid var(--hb-border, #30363f);
  background: var(--hb-bg, #1d2024);
  color: var(--hb-fg, #eceff2);
  user-select: none;
  overflow: hidden;
  transition: opacity 240ms cubic-bezier(0.23, 1, 0.32, 1), transform 260ms cubic-bezier(0.23, 1, 0.32, 1);
}
:root[data-harpia-window-maximized='true'] #${BOOT_SPLASH_ELEMENT_ID} {
  border-radius: 0;
  border: none;
}
#${BOOT_SPLASH_ELEMENT_ID}.is-leaving {
  opacity: 0;
  transform: scale(0.985);
  pointer-events: none;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-bg {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-grid {
  position: absolute;
  inset: -24px;
  background-image:
    linear-gradient(to right, var(--hb-grid, rgba(255, 255, 255, 0.032)) 1px, transparent 1px),
    linear-gradient(to bottom, var(--hb-grid, rgba(255, 255, 255, 0.032)) 1px, transparent 1px);
  background-size: 32px 32px;
  mask-image: radial-gradient(circle at 50% 47%, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.22) 52%, transparent 74%);
  opacity: 0;
  animation: hb-fade-in 480ms cubic-bezier(0.23, 1, 0.32, 1) forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-axis {
  position: absolute;
  left: 50%;
  top: 14%;
  bottom: 24%;
  width: 1px;
  background: linear-gradient(to bottom, transparent, color-mix(in srgb, var(--hb-accent, #d9531e) 55%, transparent) 30%, color-mix(in srgb, var(--hb-accent, #d9531e) 55%, transparent) 70%, transparent);
  transform-origin: center;
  transform: scaleY(0);
  animation:
    hb-axis-draw 460ms cubic-bezier(0.23, 1, 0.32, 1) forwards,
    hb-guide-settle 380ms ease 860ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-crosshair {
  position: absolute;
  left: 50%;
  top: 46%;
  width: 240px;
  height: 1px;
  margin-left: -120px;
  background: linear-gradient(to right, transparent, var(--hb-cross, rgba(255, 255, 255, 0.14)) 30%, var(--hb-cross, rgba(255, 255, 255, 0.14)) 70%, transparent);
  transform: scaleX(0);
  animation:
    hb-cross-draw 400ms cubic-bezier(0.23, 1, 0.32, 1) 90ms forwards,
    hb-guide-settle 380ms ease 860ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-mark {
  position: relative;
  z-index: 2;
  width: 176px;
  height: 176px;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-mark svg {
  width: 100%;
  height: 100%;
  overflow: visible;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-facet {
  fill-opacity: 0;
  stroke-width: 5;
  stroke-linejoin: round;
  stroke-dasharray: 900;
  stroke-dashoffset: 900;
  animation:
    hb-stroke-draw 500ms cubic-bezier(0.23, 1, 0.32, 1) var(--d, 0ms) forwards,
    hb-facet-fill 320ms cubic-bezier(0.23, 1, 0.32, 1) calc(var(--d, 0ms) + 320ms) forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-footer {
  position: relative;
  z-index: 2;
  margin-top: 22px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-track {
  position: relative;
  width: 124px;
  height: 2px;
  border-radius: 999px;
  background: var(--hb-track, rgba(255, 255, 255, 0.08));
  overflow: hidden;
  opacity: 0;
  animation: hb-fade-in 240ms ease 180ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-bar {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent 0%, var(--hb-accent, #d9531e) 35%, color-mix(in srgb, var(--hb-accent, #d9531e) 70%, #ffffff) 65%, transparent 100%);
  transform-origin: left center;
  animation: hb-progress-sweep 1.35s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-status {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--hb-muted, #87909e);
  opacity: 0;
  animation: hb-fade-in 260ms ease 280ms forwards;
}
@keyframes hb-fade-in { to { opacity: 1; } }
@keyframes hb-axis-draw { to { transform: scaleY(1); } }
@keyframes hb-cross-draw { to { transform: scaleX(1); } }
@keyframes hb-guide-settle { to { opacity: 0.14; } }
@keyframes hb-stroke-draw { to { stroke-dashoffset: 0; } }
@keyframes hb-facet-fill {
  0% { fill-opacity: 0; stroke-opacity: 1; }
  100% { fill-opacity: 1; stroke-opacity: 0; }
}
@keyframes hb-progress-sweep {
  0% { transform: translateX(-100%) scaleX(0.45); }
  50% { transform: translateX(35%) scaleX(0.65); }
  100% { transform: translateX(135%) scaleX(0.45); }
}
@media (prefers-reduced-motion: reduce) {
  #${BOOT_SPLASH_ELEMENT_ID} {
    transition: opacity 120ms ease;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-grid,
  #${BOOT_SPLASH_ELEMENT_ID} .hb-track,
  #${BOOT_SPLASH_ELEMENT_ID} .hb-status {
    animation: none;
    opacity: 1;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-axis,
  #${BOOT_SPLASH_ELEMENT_ID} .hb-crosshair {
    animation: none;
    opacity: 0.14;
    transform: none;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-facet {
    animation: none;
    stroke-dashoffset: 0;
    stroke-opacity: 0;
    fill-opacity: 1;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-bar {
    animation: none;
    transform: scaleX(0.65);
  }
}
</style>`
}

export function renderBootSplashThemeScript(): string {
  return `<script id="${BOOT_SPLASH_SCRIPT_ID}">
(function(){
  try {
    var raw = localStorage.getItem(${JSON.stringify(BOOT_THEME_STORAGE_KEY)});
    if (!raw) return;
    var t = JSON.parse(raw);
    if (!t || typeof t !== 'object') return;
    var s = document.documentElement.style;
    var light = t.mode === 'light';
    if (typeof t.bg === 'string') s.setProperty('--hb-bg', t.bg);
    if (typeof t.border === 'string') s.setProperty('--hb-border', t.border);
    if (typeof t.fg === 'string') s.setProperty('--hb-fg', t.fg);
    if (typeof t.muted === 'string') s.setProperty('--hb-muted', t.muted);
    if (typeof t.accent === 'string') s.setProperty('--hb-accent', t.accent);
    if (light) {
      s.setProperty('--hb-primary', typeof t.fg === 'string' ? t.fg : '#18181b');
      s.setProperty('--hb-primary-stroke', typeof t.fg === 'string' ? t.fg : '#18181b');
      s.setProperty('--hb-secondary', typeof t.muted === 'string' ? t.muted : '#64748b');
      s.setProperty('--hb-secondary-stroke', typeof t.muted === 'string' ? t.muted : '#64748b');
      s.setProperty('--hb-grid', 'rgba(0, 0, 0, 0.055)');
      s.setProperty('--hb-cross', 'rgba(0, 0, 0, 0.14)');
      s.setProperty('--hb-track', 'rgba(0, 0, 0, 0.08)');
    }
  } catch (e) {}
})();
</script>`
}

export function renderBootSplashMarkup(): string {
  return `<div id="${BOOT_SPLASH_ELEMENT_ID}" role="status" aria-live="polite" aria-label="Starting Harpia">
  <div class="hb-bg" aria-hidden="true">
    <div class="hb-grid"></div>
    <div class="hb-axis"></div>
    <div class="hb-crosshair"></div>
  </div>
  <div class="hb-mark" aria-hidden="true">
    <svg viewBox="120 75 760 835" xmlns="http://www.w3.org/2000/svg">${renderBlueprintFacets()}</svg>
  </div>
  <div class="hb-footer">
    <div class="hb-track" aria-hidden="true"><div class="hb-bar"></div></div>
    <p class="hb-status">Starting Harpia…</p>
  </div>
</div>`
}
