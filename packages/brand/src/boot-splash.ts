/**
 * Self-contained CAD Blueprint boot splash generator for Harpia Studio.
 *
 * Renders directly from the canonical `MARK_SHAPES` geometry so the splash stays
 * in sync with the brand mark with zero duplicated coordinates and runs at frame 0.
 * Uses explicit SVG fill attributes + CSS classes (never inline CSS var() fills)
 * so WebKitGTK / Tauri production CSP never falls back to black facets.
 */

import { MARK_SHAPES, type AnatomyGroup, type FacetRole } from './mark.ts'
import { BRAND_COLORS } from './tokens.ts'

export const BOOT_SPLASH_ELEMENT_ID = 'harpia-boot-splash'
export const BOOT_SPLASH_STYLE_ID = 'harpia-boot-splash-style'
export const BOOT_SPLASH_SCRIPT_ID = 'harpia-boot-splash-theme'
export const BOOT_THEME_STORAGE_KEY = 'harpia.bootTheme.v1'
export const BOOT_STAGE_TOTAL = 4

export interface HarpiaBootController {
  setStage: (step: number, label: string, progress: number) => void
  finish: (label?: string) => void
}

declare global {
  interface Window {
    __HARPIA_BOOT__?: HarpiaBootController
  }
}

const GROUP_STAGGER_ORDER: Record<AnatomyGroup, number> = {
  crown: 0,
  beak: 1,
  eyes: 2,
  cheeks: 3,
  crest: 4,
  beard: 5,
}

const ROLE_FALLBACK_FILL: Record<FacetRole, string> = {
  primary: BRAND_COLORS.white,
  secondary: BRAND_COLORS.silver,
  accent: BRAND_COLORS.rustOrange,
}

const ROLE_FALLBACK_STROKE: Record<FacetRole, string> = {
  primary: '#E6EAF0',
  secondary: '#7C8594',
  accent: BRAND_COLORS.rustOrange,
}

function renderBlueprintFacets(): string {
  return MARK_SHAPES.map((shape) => {
    const isAccent = shape.role === 'accent'
    const delayMs = GROUP_STAGGER_ORDER[shape.group] * 60 + (isAccent ? 170 : 0)
    const fallbackFill = ROLE_FALLBACK_FILL[shape.role]
    const fallbackStroke = ROLE_FALLBACK_STROKE[shape.role]
    const cls = `hb-facet hb-role-${shape.role}`
    const style = `--d:${delayMs}ms;`

    if (shape.kind === 'polygon') {
      const points = shape.points.map((pt) => `${pt[0]},${pt[1]}`).join(' ')
      return `<polygon class="${cls}" fill="${fallbackFill}" stroke="${fallbackStroke}" style="${style}" points="${points}" />`
    }

    const fillRule = shape.fillRule ? ` fill-rule="${shape.fillRule}"` : ''
    return `<path class="${cls}" fill="${fallbackFill}" stroke="${fallbackStroke}" style="${style}" d="${shape.d}"${fillRule} />`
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
  transition: opacity 150ms cubic-bezier(0.23, 1, 0.32, 1), transform 160ms cubic-bezier(0.23, 1, 0.32, 1);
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
  mask-image: radial-gradient(circle at 50% 45%, rgba(0, 0, 0, 0.92) 0%, rgba(0, 0, 0, 0.2) 48%, transparent 70%);
  opacity: 0;
  animation: hb-fade-in 420ms cubic-bezier(0.23, 1, 0.32, 1) forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-mark {
  position: relative;
  z-index: 2;
  width: 164px;
  height: 164px;
  display: flex;
  align-items: center;
  justify-content: center;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-axis {
  position: absolute;
  left: 50%;
  top: -18px;
  bottom: -14px;
  width: 1px;
  background: linear-gradient(to bottom, transparent, color-mix(in srgb, var(--hb-accent, #d9531e) 42%, transparent) 30%, color-mix(in srgb, var(--hb-accent, #d9531e) 42%, transparent) 70%, transparent);
  transform-origin: center;
  transform: scaleY(0);
  pointer-events: none;
  animation:
    hb-axis-draw 420ms cubic-bezier(0.23, 1, 0.32, 1) forwards,
    hb-guide-settle 340ms ease 700ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-crosshair {
  position: absolute;
  left: -28px;
  right: -28px;
  top: 50%;
  height: 1px;
  background: linear-gradient(to right, transparent, var(--hb-cross, rgba(255, 255, 255, 0.14)) 30%, var(--hb-cross, rgba(255, 255, 255, 0.14)) 70%, transparent);
  transform-origin: center;
  transform: scaleX(0);
  pointer-events: none;
  animation:
    hb-cross-draw 380ms cubic-bezier(0.23, 1, 0.32, 1) 70ms forwards,
    hb-guide-settle 340ms ease 700ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-mark svg {
  position: relative;
  z-index: 1;
  width: 100%;
  height: 100%;
  overflow: visible;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-role-primary {
  fill: var(--hb-primary, ${BRAND_COLORS.white});
  stroke: var(--hb-primary-stroke, #E6EAF0);
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-role-secondary {
  fill: var(--hb-secondary, ${BRAND_COLORS.silver});
  stroke: var(--hb-secondary-stroke, #7C8594);
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-role-accent {
  fill: var(--hb-accent, ${BRAND_COLORS.rustOrange});
  stroke: var(--hb-accent, ${BRAND_COLORS.rustOrange});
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
  margin-top: 26px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  width: 196px;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-track {
  position: relative;
  width: 196px;
  height: 2px;
  border-radius: 999px;
  background: var(--hb-track, rgba(255, 255, 255, 0.08));
  overflow: hidden;
  opacity: 0;
  animation: hb-fade-in 240ms cubic-bezier(0.23, 1, 0.32, 1) 120ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-fill {
  position: absolute;
  inset: 0;
  border-radius: 999px;
  background: linear-gradient(90deg, color-mix(in srgb, var(--hb-accent, #d9531e) 75%, #ffffff) 0%, var(--hb-accent, #d9531e) 100%);
  transform-origin: left center;
  transform: scaleX(0.08);
  will-change: transform;
  overflow: hidden;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-sheen {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.38) 50%, transparent 100%);
  transform: translateX(-100%);
  animation: hb-sheen-glide 1.5s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 196px;
  height: 16px;
  opacity: 0;
  animation: hb-fade-in 260ms cubic-bezier(0.23, 1, 0.32, 1) 160ms forwards;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-step {
  flex-shrink: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em;
  color: color-mix(in srgb, var(--hb-muted, #87909e) 75%, transparent);
  white-space: nowrap;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-status {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  letter-spacing: 0.02em;
  color: var(--hb-muted, #87909e);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: opacity 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 180ms cubic-bezier(0.23, 1, 0.32, 1);
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-status.is-swapping {
  opacity: 0;
  transform: translateY(3px);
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
@keyframes hb-sheen-glide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(120%); }
}
@media (prefers-reduced-motion: reduce) {
  #${BOOT_SPLASH_ELEMENT_ID} {
    transition: opacity 120ms ease;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-grid,
  #${BOOT_SPLASH_ELEMENT_ID} .hb-track,
  #${BOOT_SPLASH_ELEMENT_ID} .hb-meta {
    animation: none;
    opacity: 1;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-facet {
    animation: none;
    stroke-dashoffset: 0;
    stroke-opacity: 0;
    fill-opacity: 1;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-axis,
  #${BOOT_SPLASH_ELEMENT_ID} .hb-crosshair {
    animation: none;
    opacity: 0.14;
    transform: none;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-sheen {
    animation: none;
    display: none;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-status {
    transition: opacity 100ms ease;
  }
  #${BOOT_SPLASH_ELEMENT_ID} .hb-status.is-swapping {
    transform: none;
  }
}
</style>`
}

export function renderBootSplashThemeScript(): string {
  return `<script id="${BOOT_SPLASH_SCRIPT_ID}">
(function(){
  try {
    var raw = localStorage.getItem(${JSON.stringify(BOOT_THEME_STORAGE_KEY)});
    if (raw) {
      var t = JSON.parse(raw);
      if (t && typeof t === 'object') {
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
      }
    }
  } catch (e) {}

  var TOTAL = ${BOOT_STAGE_TOTAL};
  var current = 0.08;
  var target = 0.16;
  var ceiling = 0.42;
  var finishing = false;
  var dismissed = false;
  var lastTime = 0;
  var rafId = 0;
  var fallbackTimer = 0;
  var reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function getEls() {
    var root = document.getElementById(${JSON.stringify(BOOT_SPLASH_ELEMENT_ID)});
    if (!root) return null;
    return {
      root: root,
      fill: root.querySelector('.hb-fill'),
      step: root.querySelector('.hb-step'),
      status: root.querySelector('.hb-status')
    };
  }

  function applyScale(val) {
    var els = getEls();
    if (els && els.fill) {
      els.fill.style.transform = 'scaleX(' + Math.max(0.06, Math.min(1, val)).toFixed(4) + ')';
    }
  }

  function removeSplash() {
    if (dismissed) return;
    dismissed = true;
    if (rafId) cancelAnimationFrame(rafId);
    if (fallbackTimer) clearTimeout(fallbackTimer);
    var els = getEls();
    if (!els) return;
    els.root.classList.add('is-leaving');
    var cleanup = function() {
      var n = document.getElementById(${JSON.stringify(BOOT_SPLASH_ELEMENT_ID)});
      if (n) n.remove();
      var st = document.getElementById(${JSON.stringify(BOOT_SPLASH_STYLE_ID)});
      if (st) st.remove();
      var sc = document.getElementById(${JSON.stringify(BOOT_SPLASH_SCRIPT_ID)});
      if (sc) sc.remove();
      document.body.style.removeProperty('background');
      document.body.style.removeProperty('margin');
    };
    var safety = setTimeout(cleanup, reduced ? 120 : 200);
    els.root.addEventListener('transitionend', function() {
      clearTimeout(safety);
      cleanup();
    }, { once: true });
  }

  function tick(now) {
    if (dismissed) return;
    if (!lastTime) lastTime = now;
    var dt = Math.min(48, Math.max(4, now - lastTime));
    lastTime = now;

    if (!finishing && target < ceiling) {
      target += (ceiling - target) * (1 - Math.exp(-dt / 1400));
    }

    var tau = finishing ? 28 : 160;
    current += (target - current) * (1 - Math.exp(-dt / tau));
    if (finishing && current >= 0.985) {
      current = 1;
      applyScale(1);
      setTimeout(removeSplash, reduced ? 16 : 25);
      return;
    }
    applyScale(current);
    rafId = requestAnimationFrame(tick);
  }

  function startLoop() {
    if (rafId || dismissed) return;
    if (reduced) {
      applyScale(target);
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  function setStage(step, label, progress) {
    if (dismissed) return;
    var clampedStep = Math.max(1, Math.min(TOTAL, Math.round(step)));
    var p = Math.max(target, Math.min(0.96, progress));
    target = p;
    ceiling = Math.min(0.97, Math.max(ceiling, p + 0.18));
    var els = getEls();
    if (els) {
      if (els.step) els.step.textContent = clampedStep + '/' + TOTAL;
      if (els.status && els.status.textContent !== label) {
        els.status.textContent = label;
      }
    }
    if (reduced) applyScale(target);
    else startLoop();
  }

  function finish(label) {
    if (dismissed || finishing) return;
    finishing = true;
    target = 1;
    ceiling = 1;
    var els = getEls();
    if (els) {
      if (els.step) els.step.textContent = TOTAL + '/' + TOTAL;
      if (els.status) {
        els.status.classList.remove('is-swapping');
        els.status.textContent = label || 'Ready';
      }
    }
    if (reduced) {
      applyScale(1);
      setTimeout(removeSplash, 60);
      return;
    }
    startLoop();
    fallbackTimer = setTimeout(function() {
      applyScale(1);
      removeSplash();
    }, 150);
  }

  window.__HARPIA_BOOT__ = { setStage: setStage, finish: finish };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startLoop, { once: true });
  } else {
    startLoop();
  }
})();
</script>`
}

export function renderBootSplashMarkup(): string {
  return `<div id="${BOOT_SPLASH_ELEMENT_ID}" role="status" aria-live="polite" aria-label="Starting Harpia">
  <div class="hb-bg" aria-hidden="true">
    <div class="hb-grid"></div>
  </div>
  <div class="hb-mark" aria-hidden="true">
    <div class="hb-axis"></div>
    <div class="hb-crosshair"></div>
    <svg viewBox="120 75 760 835" xmlns="http://www.w3.org/2000/svg">${renderBlueprintFacets()}</svg>
  </div>
  <div class="hb-footer">
    <div class="hb-track" aria-hidden="true"><div class="hb-fill"><div class="hb-sheen"></div></div></div>
    <div class="hb-meta">
      <p class="hb-status">Loading UI</p>
      <span class="hb-step">1/${BOOT_STAGE_TOTAL}</span>
    </div>
  </div>
</div>`
}

export function updateBootSplashStage(step: number, label: string, progress: number): void {
  if (typeof window === 'undefined') return
  if (window.__HARPIA_BOOT__) {
    window.__HARPIA_BOOT__.setStage(step, label, progress)
    return
  }
  // Direct DOM fallback when inline script is blocked by strict CSP.
  const root = document.getElementById(BOOT_SPLASH_ELEMENT_ID)
  if (!root) return
  const fill = root.querySelector<HTMLElement>('.hb-fill')
  const stepEl = root.querySelector<HTMLElement>('.hb-step')
  const statusEl = root.querySelector<HTMLElement>('.hb-status')
  if (fill) {
    fill.style.transition = 'transform 220ms cubic-bezier(0.23, 1, 0.32, 1)'
    fill.style.transform = `scaleX(${Math.max(0.06, Math.min(1, progress)).toFixed(4)})`
  }
  if (stepEl) stepEl.textContent = `${Math.max(1, Math.min(BOOT_STAGE_TOTAL, Math.round(step)))}/${BOOT_STAGE_TOTAL}`
  if (statusEl) statusEl.textContent = label
}

export function finishBootSplash(label = 'Ready'): void {
  if (typeof window === 'undefined') return
  if (window.__HARPIA_BOOT__) {
    window.__HARPIA_BOOT__.finish(label)
    return
  }
  // Direct DOM fallback when inline script is blocked by strict CSP.
  const root = document.getElementById(BOOT_SPLASH_ELEMENT_ID)
  if (!root) return
  const fill = root.querySelector<HTMLElement>('.hb-fill')
  const stepEl = root.querySelector<HTMLElement>('.hb-step')
  const statusEl = root.querySelector<HTMLElement>('.hb-status')
  if (fill) {
    fill.style.transition = 'transform 180ms cubic-bezier(0.23, 1, 0.32, 1)'
    fill.style.transform = 'scaleX(1)'
  }
  if (stepEl) stepEl.textContent = `${BOOT_STAGE_TOTAL}/${BOOT_STAGE_TOTAL}`
  if (statusEl) statusEl.textContent = label
  window.setTimeout(() => {
    root.classList.add('is-leaving')
    window.setTimeout(() => {
      root.remove()
      document.getElementById(BOOT_SPLASH_STYLE_ID)?.remove()
      document.getElementById(BOOT_SPLASH_SCRIPT_ID)?.remove()
      document.body.style.removeProperty('background')
      document.body.style.removeProperty('margin')
    }, 180)
  }, 40)
}
