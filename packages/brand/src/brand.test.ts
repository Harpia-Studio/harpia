import { describe, expect, it } from "vite-plus/test";
import {
  ALL_MARK_VERTICES,
  ARTBOARD,
  BOOT_SPLASH_ELEMENT_ID,
  HARPIA_WORDMARK,
  MARK_BOUNDS,
  MARK_SHAPES,
  layoutVectorText,
  renderAppIconSvg,
  renderBannerSvg,
  renderBootSplashFxScript,
  renderBootSplashMarkup,
  renderBootSplashStyles,
  renderStandaloneBootSplashHtml,
  renderFaviconSvg,
  renderLockupSvg,
  renderMarkSvg,
  renderOgCardSvg,
  renderTerminalMark,
  renderWordmarkSvg,
  type BrandChannel,
  type BrandTheme,
} from "./index.ts";

describe("@harpia/brand geometric invariants", () => {
  it("enforces exact bilateral symmetry across x = 500 for every paired and centered facet", () => {
    const byId = new Map(MARK_SHAPES.map((s) => [s.id, s]));

    for (const shape of MARK_SHAPES) {
      if (shape.side === "left") {
        const rightId = shape.id.replace(/-left$/, "-right");
        const right = byId.get(rightId);
        expect(right, `missing mirrored counterpart for ${shape.id}`).toBeDefined();
        if (!right) continue;
        expect(right.role).toBe(shape.role);
        expect(right.group).toBe(shape.group);

        if (shape.kind === "polygon" && right.kind === "polygon") {
          expect(right.points.length).toBe(shape.points.length);
          // mirrorPoly reverses winding, so left[i] mirrors right[n - 1 - i]
          const n = shape.points.length;
          for (let i = 0; i < n; i += 1) {
            const lp = shape.points[i];
            const rp = right.points[n - 1 - i];
            expect(lp).toBeDefined();
            expect(rp).toBeDefined();
            if (!lp || !rp) continue;
            expect(lp[0] + rp[0]).toBeCloseTo(2 * ARTBOARD.axisX, 5);
            expect(lp[1]).toBeCloseTo(rp[1], 5);
          }
        }
      } else if (shape.side === "center" && shape.kind === "polygon") {
        // Every vertex of a centered polygon must have its mirror present in the same polygon
        for (const [x, y] of shape.points) {
          const mirrorX = 2 * ARTBOARD.axisX - x;
          const found = shape.points.some(
            ([ox, oy]) => Math.abs(ox - mirrorX) < 0.01 && Math.abs(oy - y) < 0.01,
          );
          expect(found, `centered polygon ${shape.id} is asymmetric at (${x}, ${y})`).toBe(true);
        }
      }
    }
  });

  it("keeps all vertices finite and safely inside the 1000x1000 artboard with balanced horizontal margins", () => {
    for (const [x, y] of ALL_MARK_VERTICES) {
      expect(Number.isFinite(x)).toBe(true);
      expect(Number.isFinite(y)).toBe(true);
      expect(x).toBeGreaterThan(50);
      expect(x).toBeLessThan(ARTBOARD.size - 50);
      expect(y).toBeGreaterThan(50);
      expect(y).toBeLessThan(ARTBOARD.size - 50);
    }

    const leftMargin = MARK_BOUNDS.minX;
    const rightMargin = ARTBOARD.size - MARK_BOUNDS.maxX;
    expect(Math.abs(leftMargin - rightMargin)).toBeLessThan(0.1);
  });

  it("compiles well-formed, font-free, deterministic SVGs for all themes and channels", () => {
    const themes: readonly BrandTheme[] = [
      "dark",
      "light",
      "transparent",
      "mono-light",
      "mono-dark",
      "accent",
    ];

    for (const theme of themes) {
      const svg1 = renderMarkSvg({ theme });
      const svg2 = renderMarkSvg({ theme });
      expect(svg1).toBe(svg2);
      expect(svg1.startsWith("<svg ")).toBe(true);
      expect(svg1.trimEnd().endsWith("</svg>")).toBe(true);
      expect(svg1).not.toContain("NaN");
      expect(svg1).not.toContain("Infinity");
      expect(svg1).not.toContain("<text");
    }

    const channels: readonly BrandChannel[] = ["prod", "preview", "dev"];
    for (const channel of channels) {
      const icon = renderAppIconSvg({ channel });
      expect(icon).not.toContain("NaN");
      expect(icon).not.toContain("<text");
      if (channel === "prod") {
        expect(icon).not.toContain("channel-badge");
      } else {
        expect(icon).toContain("channel-badge");
      }
    }

    const blueprint = renderMarkSvg({ blueprint: true });
    expect(blueprint).toContain("harpia-blueprint-guides");
    expect(blueprint).not.toContain("NaN");

    const favicon = renderFaviconSvg();
    expect(favicon).toContain("harpia-plate-bg");
    expect(favicon).toContain('rx="210"');
  });

  it("builds font-free pure-vector wordmark, lockups, banner, OG card, and terminal mark", () => {
    expect(HARPIA_WORDMARK.glyphs.map((g) => g.char).join("")).toBe("HARPIA");
    expect(HARPIA_WORDMARK.width).toBeGreaterThan(500);

    const wordmark = renderWordmarkSvg({ theme: "dark" });
    expect(wordmark).not.toContain("<text");
    expect(wordmark).not.toContain("NaN");

    const lockup = renderLockupSvg({ theme: "light", background: true });
    expect(lockup).not.toContain("<text");
    expect(lockup).toContain("harpia-backing");

    const banner = renderBannerSvg({ theme: "dark" });
    expect(banner).toContain('viewBox="0 0 1280 360"');
    expect(banner).not.toContain("<text");

    const og = renderOgCardSvg();
    expect(og).toContain('viewBox="0 0 1200 630"');
    expect(og).toContain("getharpia.dev");

    expect(() => layoutVectorText("Z")).toThrow(/Unsupported vector glyph/);

    const termColor = renderTerminalMark({ width: 28, color: true });
    const termPlain = renderTerminalMark({ width: 28, color: false });
    expect(termColor).toContain("\x1b[38;2;217;83;30m");
    expect(termPlain).not.toContain("\x1b[");
    expect(termPlain.split("\n").length).toBeGreaterThan(10);
  });

  it("generates a self-contained CAD Blueprint boot splash with all mark facets, stage progress, and reduced-motion support", () => {
    const markup = renderBootSplashMarkup();
    const styles = renderBootSplashStyles();
    const facetCount = (markup.match(/class="hb-facet\b/g) ?? []).length;
    const explicitFillAndStrokeCount = (
      markup.match(/class="hb-facet[^"]*" fill="#[0-9A-Fa-f]{6}" stroke="#[0-9A-Fa-f]{6}"/g) ?? []
    ).length;

    expect(markup).toContain(`id="${BOOT_SPLASH_ELEMENT_ID}"`);
    expect(markup).not.toContain("1/4");
    expect(markup).toContain("Connecting core...");
    expect(markup).not.toContain("Loading UI");
    expect(markup).toContain('class="hb-fill"');
    expect(markup).not.toContain("HARPIA STUDIO");
    expect(markup).not.toContain("NaN");
    expect(facetCount).toBe(MARK_SHAPES.length);
    expect(explicitFillAndStrokeCount).toBe(MARK_SHAPES.length);
    expect(styles).toContain("@keyframes hb-stroke-draw");
    expect(styles).toContain("@keyframes hb-facet-fill");
    expect(styles).toContain("stroke-dasharray: 900;");
    expect(styles).toContain("@media (prefers-reduced-motion: reduce)");
    expect(markup).toContain('class="hb-pcb-canvas"');

    const fxScript = renderBootSplashFxScript();
    expect(() => new Function(fxScript)).not.toThrow();
    expect(fxScript).toContain("prefers-reduced-motion: reduce");

    const standalone = renderStandaloneBootSplashHtml();
    expect(standalone).toContain('<script src="/splash-fx.js" defer></script>');
    expect(standalone).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });
});
