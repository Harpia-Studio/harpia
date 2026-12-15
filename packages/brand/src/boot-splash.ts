/** CAD Blueprint boot splash generator using explicit SVG fills so production CSP stays safe. */

import { MARK_SHAPES, type AnatomyGroup, type FacetRole } from "./mark.ts";
import { BRAND_COLORS } from "./tokens.ts";

export const BOOT_SPLASH_ELEMENT_ID = "harpia-boot-splash";
export const BOOT_SPLASH_STYLE_ID = "harpia-boot-splash-style";
export const BOOT_SPLASH_SCRIPT_ID = "harpia-boot-splash-theme";
export const BOOT_THEME_STORAGE_KEY = "harpia.bootTheme.v1";
export const BOOT_STAGE_TOTAL = 1;
export const BOOT_STATUS_LABEL = "Connecting core...";

export interface HarpiaBootController {
  setStage: (step: number, label: string, progress: number) => void;
  finish: (label?: string) => void;
}

declare global {
  interface Window {
    __HARPIA_BOOT__?: HarpiaBootController;
  }
}

const GROUP_STAGGER_ORDER: Record<AnatomyGroup, number> = {
  crown: 0,
  beak: 1,
  eyes: 2,
  cheeks: 3,
  crest: 4,
  beard: 5,
};

const ROLE_FALLBACK_FILL: Record<FacetRole, string> = {
  primary: BRAND_COLORS.white,
  secondary: BRAND_COLORS.silver,
  accent: BRAND_COLORS.rustOrange,
};

const ROLE_FALLBACK_STROKE: Record<FacetRole, string> = {
  primary: "#E6EAF0",
  secondary: "#7C8594",
  accent: BRAND_COLORS.rustOrange,
};

function renderBlueprintFacets(): string {
  return MARK_SHAPES.map((shape) => {
    const isAccent = shape.role === "accent";
    const delayMs = GROUP_STAGGER_ORDER[shape.group] * 60 + (isAccent ? 170 : 0);
    const fallbackFill = ROLE_FALLBACK_FILL[shape.role];
    const fallbackStroke = ROLE_FALLBACK_STROKE[shape.role];
    const cls = `hb-facet hb-role-${shape.role}`;
    const style = `--d:${delayMs}ms;`;

    if (shape.kind === "polygon") {
      const points = shape.points.map((pt) => `${pt[0]},${pt[1]}`).join(" ");
      return `<polygon class="${cls}" fill="${fallbackFill}" stroke="${fallbackStroke}" style="${style}" points="${points}" />`;
    }

    const fillRule = shape.fillRule ? ` fill-rule="${shape.fillRule}"` : "";
    return `<path class="${cls}" fill="${fallbackFill}" stroke="${fallbackStroke}" style="${style}" d="${shape.d}"${fillRule} />`;
  }).join("");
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
  inset: 0;
  background-image:
    linear-gradient(to right, var(--hb-grid, rgba(255, 255, 255, 0.036)) 1px, transparent 1px),
    linear-gradient(to bottom, var(--hb-grid, rgba(255, 255, 255, 0.036)) 1px, transparent 1px);
  background-size: 32px 32px;
  background-position: center center;
  opacity: 0;
  animation: hb-fade-in 380ms cubic-bezier(0.23, 1, 0.32, 1) forwards;
  transition: opacity 160ms ease;
}
#${BOOT_SPLASH_ELEMENT_ID}.is-pcb-live .hb-grid {
  opacity: 0;
  animation: none;
}
#${BOOT_SPLASH_ELEMENT_ID} .hb-pcb-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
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
  justify-content: center;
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
  #${BOOT_SPLASH_ELEMENT_ID} .hb-pcb-canvas {
    display: none;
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
</style>`;
}

export function renderBootSplashThemeScript(): string {
  return `<script id="${BOOT_SPLASH_SCRIPT_ID}">
(function(){
  try {
    var s = document.documentElement.style;
    var rootEl = document.documentElement;
    var t = null;
    var raw = localStorage.getItem(${JSON.stringify(BOOT_THEME_STORAGE_KEY)});
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') t = parsed;
    }
    var bootBg = s.getPropertyValue('--boot-background').trim() || s.backgroundColor.trim();
    var bootFg = s.getPropertyValue('--boot-foreground').trim();
    var bootAccent = s.getPropertyValue('--boot-accent').trim();
    var bg = (t && typeof t.bg === 'string' && t.bg) || bootBg || '';
    var fg = (t && typeof t.fg === 'string' && t.fg) || bootFg || '';
    var accent = (t && typeof t.accent === 'string' && t.accent) || bootAccent || '';
    var border = (t && typeof t.border === 'string' && t.border) || '';
    var muted = (t && typeof t.muted === 'string' && t.muted) || '';
    var isLight = t && (t.mode === 'light' || t.mode === 'dark')
      ? t.mode === 'light'
      : !rootEl.classList.contains('dark');

    if (bg) s.setProperty('--hb-bg', bg);
    if (fg) s.setProperty('--hb-fg', fg);
    if (accent) s.setProperty('--hb-accent', accent);
    if (border) {
      s.setProperty('--hb-border', border);
    } else if (fg && bg) {
      s.setProperty('--hb-border', 'color-mix(in srgb, ' + fg + ' 14%, ' + bg + ')');
    }
    if (muted) {
      s.setProperty('--hb-muted', muted);
    } else if (fg && bg) {
      s.setProperty('--hb-muted', 'color-mix(in srgb, ' + fg + ' 58%, ' + bg + ')');
    }
    if (fg) {
      s.setProperty('--hb-primary', fg);
      s.setProperty('--hb-primary-stroke', fg);
      s.setProperty('--hb-secondary', muted || ('color-mix(in srgb, ' + fg + ' 56%, ' + (bg || (isLight ? '#ffffff' : '#000000')) + ')'));
      s.setProperty('--hb-secondary-stroke', muted || ('color-mix(in srgb, ' + fg + ' 56%, ' + (bg || (isLight ? '#ffffff' : '#000000')) + ')'));
      s.setProperty('--hb-grid', 'color-mix(in srgb, ' + fg + (isLight ? ' 6%, transparent)' : ' 4.5%, transparent)'));
      s.setProperty('--hb-cross', 'color-mix(in srgb, ' + fg + ' 15%, transparent)');
      s.setProperty('--hb-track', 'color-mix(in srgb, ' + fg + ' 10%, transparent)');
    } else if (isLight) {
      s.setProperty('--hb-bg', bg || '#f6f7f9');
      s.setProperty('--hb-border', border || '#e2e8f0');
      s.setProperty('--hb-fg', '#18181b');
      s.setProperty('--hb-muted', '#64748b');
      s.setProperty('--hb-primary', '#18181b');
      s.setProperty('--hb-primary-stroke', '#18181b');
      s.setProperty('--hb-secondary', '#64748b');
      s.setProperty('--hb-secondary-stroke', '#64748b');
      s.setProperty('--hb-grid', 'rgba(15, 23, 42, 0.055)');
      s.setProperty('--hb-cross', 'rgba(15, 23, 42, 0.14)');
      s.setProperty('--hb-track', 'rgba(15, 23, 42, 0.09)');
    }
    if (isLight) {
      rootEl.setAttribute('data-harpia-boot-theme', 'light');
    } else {
      rootEl.removeAttribute('data-harpia-boot-theme');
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

  function setStage(_step, _label, progress) {
    if (dismissed) return;
    var p = Math.max(target, Math.min(0.96, progress));
    target = p;
    ceiling = Math.min(0.97, Math.max(ceiling, p + 0.18));
    if (reduced) applyScale(target);
    else startLoop();
  }

  function finish(_label) {
    if (dismissed || finishing) return;
    finishing = true;
    target = 1;
    ceiling = 1;
    var els = getEls();
    if (els && els.status) {
      els.status.classList.remove('is-swapping');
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
${renderBootSplashFxScript()}
</script>`;
}

/**
 * Self-contained procedural Parallel PCB Bus engine (crypto-seeded mulberry32 PRNG,
 * differential-pair 90°/45° routing around a rectangular Harpia die clearance,
 * linear edge fade with zero circular vignette, and square SMD micro-pads).
 * Served as `/splash-fx.js` on Tauri desktop (`script-src 'self'`) and inlined on web.
 */
export function renderBootSplashFxScript(): string {
  return `(function(){
  var ROOT_ID = ${JSON.stringify(BOOT_SPLASH_ELEMENT_ID)};
  var STORAGE_KEY = ${JSON.stringify(BOOT_THEME_STORAGE_KEY)};
  var isLight = false;
  var bgColor = '#1d2024';

  function parseRgb(str) {
    if (!str) return null;
    var s = str.trim();
    if (s[0] === '#' && (s.length === 7 || s.length === 4)) {
      if (s.length === 4) {
        return [parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), parseInt(s[3] + s[3], 16)];
      }
      return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
    }
    var m = s.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  function resolveCssColorToRgb(colorStr, fallback) {
    if (!colorStr) return fallback;
    var parsed = parseRgb(colorStr);
    if (parsed) return parsed;
    try {
      var probe = document.createElement('canvas');
      probe.width = 1;
      probe.height = 1;
      var pctx = probe.getContext('2d');
      if (pctx) {
        pctx.clearRect(0, 0, 1, 1);
        pctx.fillStyle = colorStr;
        pctx.fillRect(0, 0, 1, 1);
        var px = pctx.getImageData(0, 0, 1, 1).data;
        if (px[3] > 0) return [px[0], px[1], px[2]];
      }
    } catch (e) {}
    return fallback;
  }

  function mixRgb(a, b, t) {
    return [
      Math.round(a[0] + (b[0] - a[0]) * t),
      Math.round(a[1] + (b[1] - a[1]) * t),
      Math.round(a[2] + (b[2] - a[2]) * t)
    ];
  }

  function applyStoredTheme() {
    try {
      var rootEl = document.documentElement;
      var st = rootEl.style;
      var raw = localStorage.getItem(STORAGE_KEY);
      var t = null;
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') t = parsed;
      }
      var bootBg = st.getPropertyValue('--hb-bg').trim() || st.getPropertyValue('--boot-background').trim() || st.backgroundColor.trim();
      var bg = (t && typeof t.bg === 'string' && t.bg) || bootBg;
      if (bg) bgColor = bg;
      if (t && (t.mode === 'light' || t.mode === 'dark')) {
        isLight = t.mode === 'light';
      } else if (rootEl.getAttribute('data-harpia-boot-theme') === 'light') {
        isLight = true;
      } else if (!rootEl.classList.contains('dark')) {
        isLight = true;
      }
    } catch (e) {}
    if (document.documentElement.getAttribute('data-harpia-boot-theme') === 'light') {
      isLight = true;
    }
  }

  function createRng() {
    var s = 0x9e3779b9;
    try {
      var buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      s = buf[0] || s;
    } catch (e) {
      s = ((Date.now() ^ (Math.random() * 0xffffffff)) >>> 0) || s;
    }
    function next() {
      s = (s + 0x6d2b79f5) >>> 0;
      var t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    return {
      next: next,
      range: function (a, b) { return a + (b - a) * next(); },
      int: function (a, b) { return Math.floor(a + (b - a + 1) * next()); }
    };
  }

  function startPcbCanvas() {
    applyStoredTheme();
    var reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;

    var root = document.getElementById(ROOT_ID);
    if (!root) return;
    var canvas = root.querySelector('.hb-pcb-canvas');
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    var rootCs = getComputedStyle(document.documentElement);
    var computedBg = getComputedStyle(root).backgroundColor;
    var bgRgb = resolveCssColorToRgb(
      rootCs.getPropertyValue('--hb-bg').trim() || bgColor || computedBg,
      isLight ? [246, 247, 249] : [29, 32, 36]
    );
    var fgRgb = resolveCssColorToRgb(
      rootCs.getPropertyValue('--hb-fg').trim(),
      isLight ? [24, 24, 27] : [236, 239, 242]
    );
    var accentRgb = resolveCssColorToRgb(
      rootCs.getPropertyValue('--hb-accent').trim(),
      [217, 83, 30]
    );
    var warmCoreRgb = isLight ? mixRgb(accentRgb, [255, 255, 255], 0.28) : mixRgb(accentRgb, [255, 255, 255], 0.72);
    var coolRgbArr = isLight ? mixRgb(fgRgb, accentRgb, 0.18) : mixRgb(fgRgb, accentRgb, 0.24);
    var coolCoreRgb = isLight ? fgRgb : [255, 255, 255];

    var bgSolid = 'rgb(' + bgRgb[0] + ',' + bgRgb[1] + ',' + bgRgb[2] + ')';
    var bgZero = 'rgba(' + bgRgb[0] + ',' + bgRgb[1] + ',' + bgRgb[2] + ',0)';

    var pal = {
      grid: 'rgba(' + fgRgb.join(',') + ',' + (isLight ? '0.06' : '0.042') + ')',
      warmRgb: accentRgb.join(', '),
      warmCore: warmCoreRgb.join(', '),
      coolRgb: coolRgbArr.join(', '),
      coolCore: coolCoreRgb.join(', '),
      blend: isLight ? 'source-over' : 'lighter',
      alphaBoost: isLight ? 0.92 : 1.0
    };

    var rng = createRng();
    var CELL = 32;
    var DIRS = [
      { dx: 1, dy: 0 },
      { dx: 0, dy: 1 },
      { dx: -1, dy: 0 },
      { dx: 0, dy: -1 }
    ];
    var agents = [];
    var smdPads = [];
    var afterimages = [];
    var maxAgents = 10;

    function gridToPx(gx, gy, w, h) {
      var ox = Math.floor(w * 0.5) - CELL * 0.5;
      var oy = Math.floor(h * 0.5) - CELL * 0.5;
      return { x: ox + gx * CELL + 0.5, y: oy + gy * CELL + 0.5 };
    }

    function inRectDie(gx, gy) {
      return Math.abs(gx) <= 3 && Math.abs(gy) <= 3;
    }

    function createOneAgent(gx, gy, dirIdx, speed, tailCells, warm, stepsLeft, prewarm) {
      var d = DIRS[dirIdx];
      var a = {
        gx: gx,
        gy: gy,
        dirIdx: dirIdx,
        nx: gx + d.dx,
        ny: gy + d.dy,
        t: prewarm ? rng.range(0, 1) : 0,
        speed: speed,
        tailCells: tailCells,
        warm: warm,
        stepsLeft: stepsLeft,
        dying: false,
        fade: 1,
        history: [{ gx: gx, gy: gy }],
        visited: Object.create(null)
      };
      a.visited[gx + ',' + gy] = true;
      return a;
    }

    function spawnGroup(w, h, prewarm) {
      var maxGx = Math.max(4, Math.ceil((w * 0.5) / CELL) + 1);
      var maxGy = Math.max(3, Math.ceil((h * 0.5) / CELL) + 1);
      var edge = rng.int(0, 3);
      var gx = 0, gy = 0, dirIdx = 0;
      if (edge === 0) { gx = -maxGx; gy = rng.int(-maxGy + 2, maxGy - 2); dirIdx = 0; }
      else if (edge === 1) { gx = maxGx; gy = rng.int(-maxGy + 2, maxGy - 2); dirIdx = 2; }
      else if (edge === 2) { gy = -maxGy; gx = rng.int(-maxGx + 2, maxGx - 2); dirIdx = 1; }
      else { gy = maxGy; gx = rng.int(-maxGx + 2, maxGx - 2); dirIdx = 3; }

      var speed = rng.range(5.2, 8.8);
      var tail = rng.range(4.2, 7.6);
      var warm = rng.next() < 0.64;
      var steps = rng.int(9, 18);

      var list = [createOneAgent(gx, gy, dirIdx, speed, tail, warm, steps, prewarm)];
      if (agents.length + 2 <= maxAgents + 1 && rng.next() < 0.42) {
        var perp = DIRS[(dirIdx + 1) % 4];
        list.push(createOneAgent(gx + perp.dx, gy + perp.dy, dirIdx, speed, tail * 0.9, warm, steps, prewarm));
      }
      return list;
    }

    function chooseNext(a, w, h) {
      var maxGx = Math.max(4, Math.ceil((w * 0.5) / CELL) + 1);
      var maxGy = Math.max(3, Math.ceil((h * 0.5) / CELL) + 1);
      var cur = a.dirIdx;
      var rev = (cur + 2) % 4;
      var candidates = [];

      for (var i = 0; i < 4; i++) {
        if (i === rev) continue;
        var d = DIRS[i];
        var tx = a.gx + d.dx;
        var ty = a.gy + d.dy;
        if (Math.abs(tx) > maxGx + 1 || Math.abs(ty) > maxGy + 1) continue;
        if (a.visited[tx + ',' + ty] || inRectDie(tx, ty)) continue;
        candidates.push({ dirIdx: i, tx: tx, ty: ty, w: i === cur ? 0.65 : 0.25, diag: false });
      }

      if (rng.next() < 0.26) {
        var side = rng.next() < 0.5 ? (cur + 3) % 4 : (cur + 1) % 4;
        var dx2 = a.gx + DIRS[cur].dx + DIRS[side].dx;
        var dy2 = a.gy + DIRS[cur].dy + DIRS[side].dy;
        if (Math.abs(dx2) <= maxGx && Math.abs(dy2) <= maxGy && !inRectDie(dx2, dy2) && !a.visited[dx2 + ',' + dy2]) {
          candidates.push({ dirIdx: side, tx: dx2, ty: dy2, w: 0.24, diag: true });
        }
      }

      if (!candidates.length) return null;
      var total = 0;
      for (var c = 0; c < candidates.length; c++) total += candidates[c].w;
      var r = rng.next() * total;
      for (var c = 0; c < candidates.length; c++) {
        r -= candidates[c].w;
        if (r <= 0) return candidates[c];
      }
      return candidates[candidates.length - 1];
    }

    function step(dt, w, h) {
      while (agents.length < maxAgents) {
        var grp = spawnGroup(w, h, agents.length < maxAgents);
        for (var g = 0; g < grp.length; g++) agents.push(grp[g]);
      }
      for (var i = agents.length - 1; i >= 0; i--) {
        var a = agents[i];
        if (a.dying) {
          a.fade -= dt * 1.5;
          if (a.fade <= 0) agents.splice(i, 1);
          continue;
        }
        var segLen = Math.hypot(a.nx - a.gx, a.ny - a.gy) || 1;
        a.t += (a.speed * dt) / segLen;
        while (a.t >= 1 && !a.dying) {
          a.t -= 1;
          a.gx = a.nx;
          a.gy = a.ny;
          a.history.push({ gx: a.gx, gy: a.gy });
          if (a.history.length > 20) a.history.shift();
          a.visited[a.gx + ',' + a.gy] = true;
          a.stepsLeft -= 1;

          var prevDir = a.dirIdx;
          var next = a.stepsLeft > 0 ? chooseNext(a, w, h) : null;
          if (!next) {
            a.dying = true;
            smdPads.push({ gx: a.gx, gy: a.gy, warm: a.warm, age: 0, life: 0.95, terminal: true });
            afterimages.push({ pts: a.history.slice(), warm: a.warm, age: 0, life: 1.5 });
            break;
          }
          if (next.dirIdx !== prevDir || next.diag) {
            smdPads.push({ gx: a.gx, gy: a.gy, warm: a.warm, age: 0, life: 0.65, terminal: false });
          }
          a.dirIdx = next.dirIdx;
          a.nx = next.tx;
          a.ny = next.ty;
        }
      }
      for (var p = smdPads.length - 1; p >= 0; p--) {
        smdPads[p].age += dt;
        if (smdPads[p].age >= smdPads[p].life) smdPads.splice(p, 1);
      }
      for (var m = afterimages.length - 1; m >= 0; m--) {
        afterimages[m].age += dt;
        if (afterimages[m].age >= afterimages[m].life) afterimages.splice(m, 1);
      }
    }

    function draw(w, h) {
      ctx.clearRect(0, 0, w, h);

      var ox = Math.floor(w * 0.5) - CELL * 0.5;
      var oy = Math.floor(h * 0.5) - CELL * 0.5;
      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      var startX = ((ox % CELL) + CELL) % CELL;
      for (var x = startX; x <= w; x += CELL) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, h);
      }
      var startY = ((oy % CELL) + CELL) % CELL;
      for (var y = startY; y <= h; y += CELL) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(w, y + 0.5);
      }
      ctx.stroke();

      ctx.globalCompositeOperation = pal.blend;
      ctx.lineCap = 'square';
      ctx.lineJoin = 'bevel';

      for (var m = 0; m < afterimages.length; m++) {
        var af = afterimages[m];
        var alpha = (1 - af.age / af.life) * 0.14 * pal.alphaBoost;
        if (af.pts.length < 2) continue;
        ctx.beginPath();
        var p0 = gridToPx(af.pts[0].gx, af.pts[0].gy, w, h);
        ctx.moveTo(p0.x, p0.y);
        for (var k = 1; k < af.pts.length; k++) {
          var pk = gridToPx(af.pts[k].gx, af.pts[k].gy, w, h);
          ctx.lineTo(pk.x, pk.y);
        }
        ctx.strokeStyle = 'rgba(' + (af.warm ? pal.warmRgb : pal.coolRgb) + ',' + alpha.toFixed(3) + ')';
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      for (var i = 0; i < agents.length; i++) {
        var a = agents[i];
        var headGx = a.dying ? a.gx : a.gx + (a.nx - a.gx) * a.t;
        var headGy = a.dying ? a.gy : a.gy + (a.ny - a.gy) * a.t;
        var pts = a.history.slice();
        pts.push({ gx: headGx, gy: headGy });
        if (pts.length < 2) continue;

        var remaining = a.tailCells;
        var walked = 0;
        var rgb = a.warm ? pal.warmRgb : pal.coolRgb;
        var core = a.warm ? pal.warmCore : pal.coolCore;

        for (var s = pts.length - 1; s > 0 && remaining > 0; s--) {
          var pA = pts[s];
          var pB = pts[s - 1];
          var dLen = Math.hypot(pA.gx - pB.gx, pA.gy - pB.gy);
          if (dLen < 1e-4) continue;
          var take = Math.min(dLen, remaining);
          var frac = take / dLen;
          var endGx = pA.gx + (pB.gx - pA.gx) * frac;
          var endGy = pA.gy + (pB.gy - pA.gy) * frac;
          var a0 = Math.pow(Math.max(0, 1 - walked / a.tailCells), 1.65) * a.fade * pal.alphaBoost;
          var a1 = Math.pow(Math.max(0, 1 - (walked + take) / a.tailCells), 1.65) * a.fade * pal.alphaBoost;

          var pxA = gridToPx(pA.gx, pA.gy, w, h);
          var pxB = gridToPx(endGx, endGy, w, h);
          var grad = ctx.createLinearGradient(pxA.x, pxA.y, pxB.x, pxB.y);
          grad.addColorStop(0, 'rgba(' + rgb + ',' + (a0 * 0.92).toFixed(3) + ')');
          grad.addColorStop(1, 'rgba(' + rgb + ',' + (a1 * 0.92).toFixed(3) + ')');

          ctx.strokeStyle = grad;
          ctx.lineWidth = 3.5;
          ctx.globalAlpha = 0.2;
          ctx.beginPath();
          ctx.moveTo(pxA.x, pxA.y);
          ctx.lineTo(pxB.x, pxB.y);
          ctx.stroke();

          ctx.globalAlpha = 1;
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(pxA.x, pxA.y);
          ctx.lineTo(pxB.x, pxB.y);
          ctx.stroke();

          if (walked < 0.001) {
            var tipFrac = Math.min(1, 0.4 / Math.max(0.05, dLen));
            var tipX = pxA.x + (pxB.x - pxA.x) * tipFrac;
            var tipY = pxA.y + (pxB.y - pxA.y) * tipFrac;
            var tipG = ctx.createLinearGradient(pxA.x, pxA.y, tipX, tipY);
            tipG.addColorStop(0, 'rgba(' + core + ',' + (a.fade * 0.96 * pal.alphaBoost).toFixed(3) + ')');
            tipG.addColorStop(1, 'rgba(' + core + ',0)');
            ctx.strokeStyle = tipG;
            ctx.lineWidth = 1.65;
            ctx.beginPath();
            ctx.moveTo(pxA.x, pxA.y);
            ctx.lineTo(tipX, tipY);
            ctx.stroke();
          }

          walked += take;
          remaining -= take;
        }
      }

      for (var p = 0; p < smdPads.length; p++) {
        var pad = smdPads[p];
        var u = pad.age / pad.life;
        var env = Math.sin(Math.min(1, u) * Math.PI);
        var pp = gridToPx(pad.gx, pad.gy, w, h);
        var pRgb = pad.warm ? pal.warmRgb : pal.coolRgb;
        var pCore = pad.warm ? pal.warmCore : pal.coolCore;
        var sz = pad.terminal ? 5 : 3;
        ctx.strokeStyle = 'rgba(' + pRgb + ',' + (env * 0.78 * pal.alphaBoost).toFixed(3) + ')';
        ctx.lineWidth = 1;
        ctx.strokeRect(pp.x - sz * 0.5, pp.y - sz * 0.5, sz, sz);
        ctx.fillStyle = 'rgba(' + pCore + ',' + (env * 0.85 * pal.alphaBoost).toFixed(3) + ')';
        ctx.fillRect(pp.x - 1, pp.y - 1, 2, 2);
      }

      ctx.restore();

      var margin = 42;
      var topG = ctx.createLinearGradient(0, 0, 0, margin);
      topG.addColorStop(0, bgSolid);
      topG.addColorStop(1, bgZero);
      ctx.fillStyle = topG;
      ctx.fillRect(0, 0, w, margin);

      var botG = ctx.createLinearGradient(0, h - margin, 0, h);
      botG.addColorStop(0, bgZero);
      botG.addColorStop(1, bgSolid);
      ctx.fillStyle = botG;
      ctx.fillRect(0, h - margin, w, margin);

      var leftG = ctx.createLinearGradient(0, 0, margin, 0);
      leftG.addColorStop(0, bgSolid);
      leftG.addColorStop(1, bgZero);
      ctx.fillStyle = leftG;
      ctx.fillRect(0, 0, margin, h);

      var rightG = ctx.createLinearGradient(w - margin, 0, w, 0);
      rightG.addColorStop(0, bgZero);
      rightG.addColorStop(1, bgSolid);
      ctx.fillStyle = rightG;
      ctx.fillRect(w - margin, 0, margin, h);
    }

    var lastTs = 0;
    var markedLive = false;
    function tick(ts) {
      if (!document.body.contains(root) || root.classList.contains('is-leaving')) return;
      var rect = canvas.getBoundingClientRect();
      if (rect.width >= 2 && rect.height >= 2) {
        var dpr = Math.min(2, window.devicePixelRatio || 1);
        var pw = Math.round(rect.width * dpr);
        var ph = Math.round(rect.height * dpr);
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw;
          canvas.height = ph;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (!lastTs) lastTs = ts;
        var dt = Math.min(0.05, Math.max(0.004, (ts - lastTs) / 1000));
        lastTs = ts;
        step(dt, rect.width, rect.height);
        draw(rect.width, rect.height);
        if (!markedLive) {
          markedLive = true;
          root.classList.add('is-pcb-live');
        }
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startPcbCanvas, { once: true });
  } else {
    startPcbCanvas();
  }
})();`;
}

export function renderBootSplashMarkup(): string {
  return `<div id="${BOOT_SPLASH_ELEMENT_ID}" role="status" aria-live="polite" aria-label="Starting Harpia">
  <div class="hb-bg" aria-hidden="true">
    <div class="hb-grid"></div>
    <canvas class="hb-pcb-canvas" aria-hidden="true"></canvas>
  </div>
  <div class="hb-mark" aria-hidden="true">
    <div class="hb-axis"></div>
    <div class="hb-crosshair"></div>
    <svg viewBox="120 75 760 835" xmlns="http://www.w3.org/2000/svg">${renderBlueprintFacets()}</svg>
  </div>
  <div class="hb-footer">
    <div class="hb-track" aria-hidden="true"><div class="hb-fill"><div class="hb-sheen"></div></div></div>
    <div class="hb-meta">
      <p class="hb-status">${BOOT_STATUS_LABEL}</p>
    </div>
  </div>
</div>`;
}

/**
 * Generates a standalone, zero-inline-script HTML document for the isolated Tauri v2 splash window.
 * Procedural Parallel PCB Bus routing runs from `/splash-fx.js` (`script-src 'self'`), while stage
 * progress and exit transitions are driven from Rust via privileged WebView eval off main's JS thread.
 */
export function renderStandaloneBootSplashHtml(fxScriptSrc = "/splash-fx.js"): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Harpia</title>
    ${renderBootSplashStyles()}
    <script src="${fxScriptSrc}" defer></script>
  </head>
  <body>
    ${renderBootSplashMarkup()}
  </body>
</html>
`;
}

function invokeTauriSplashCommand(command: string, args: Record<string, unknown>): void {
  if (typeof window === "undefined") return;
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke?: (cmd: string, payload?: Record<string, unknown>) => Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
  if (internals?.invoke) {
    void internals.invoke(command, args).catch(() => {});
  }
}

export function updateBootSplashStage(_step: number, _label: string, progress: number): void {
  if (typeof window === "undefined") return;
  invokeTauriSplashCommand("harpia_splash_stage", {
    step: BOOT_STAGE_TOTAL,
    label: BOOT_STATUS_LABEL,
    progress: Math.max(0.06, Math.min(1, progress)),
  });
  if (window.__HARPIA_BOOT__) {
    window.__HARPIA_BOOT__.setStage(BOOT_STAGE_TOTAL, BOOT_STATUS_LABEL, progress);
    return;
  }
  // Direct DOM fallback when inline script is blocked by strict CSP.
  const root = document.getElementById(BOOT_SPLASH_ELEMENT_ID);
  if (!root) return;
  const fill = root.querySelector<HTMLElement>(".hb-fill");
  if (fill) {
    fill.style.transition = "transform 220ms cubic-bezier(0.23, 1, 0.32, 1)";
    fill.style.transform = `scaleX(${Math.max(0.06, Math.min(1, progress)).toFixed(4)})`;
  }
}

export function finishBootSplash(_label = BOOT_STATUS_LABEL): void {
  if (typeof window === "undefined") return;
  invokeTauriSplashCommand("harpia_splash_stage", {
    step: BOOT_STAGE_TOTAL,
    label: BOOT_STATUS_LABEL,
    progress: 1,
  });
  if (window.__HARPIA_BOOT__) {
    window.__HARPIA_BOOT__.finish(BOOT_STATUS_LABEL);
    return;
  }
  // Direct DOM fallback when inline script is blocked by strict CSP.
  const root = document.getElementById(BOOT_SPLASH_ELEMENT_ID);
  if (!root) return;
  const fill = root.querySelector<HTMLElement>(".hb-fill");
  if (fill) {
    fill.style.transition = "transform 180ms cubic-bezier(0.23, 1, 0.32, 1)";
    fill.style.transform = "scaleX(1)";
  }
  window.setTimeout(() => {
    root.classList.add("is-leaving");
    window.setTimeout(() => {
      root.remove();
      document.getElementById(BOOT_SPLASH_STYLE_ID)?.remove();
      document.getElementById(BOOT_SPLASH_SCRIPT_ID)?.remove();
      document.body.style.removeProperty("background");
      document.body.style.removeProperty("margin");
    }, 180);
  }, 40);
}
