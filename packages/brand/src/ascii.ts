/**
 * Pure computational point-in-polygon rasterizer that compiles the EXACT same
 * Harpia Eagle mathematical geometry into ANSI Truecolor half-block (`▀`)
 * terminal art for `harpia` CLI banners and developer terminals.
 */

import { type Pt } from "./dsl.ts";
import { EYE_SPEC, MARK_SHAPES, type FacetRole, type MarkPathShape } from "./mark.ts";
import { ARTBOARD } from "./tokens.ts";

type PixelRole = "bg" | FacetRole;

function pointInPolygon(px: number, py: number, poly: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const pi = poly[i];
    const pj = poly[j];
    if (!pi || !pj) continue;
    const [xi, yi] = pi;
    const [xj, yj] = pj;
    const intersects =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInEye(px: number, py: number): boolean {
  for (const side of [-1, 1]) {
    const cx = side < 0 ? EYE_SPEC.centerX : 2 * ARTBOARD.axisX - EYE_SPEC.centerX;
    const localX = side < 0 ? px : 2 * ARTBOARD.axisX - px;
    const browY = EYE_SPEC.browSlope * localX + EYE_SPEC.browIntercept;
    if (py < browY) continue;
    const dist = Math.hypot(px - cx, py - EYE_SPEC.centerY);
    if (dist <= EYE_SPEC.outerRadius && dist >= EYE_SPEC.innerRadius) {
      return true;
    }
  }
  return false;
}

const BEAK_OUTER: readonly Pt[] =
  MARK_SHAPES.find((s): s is MarkPathShape => s.id === "beak" && s.kind === "path")?.anchors ?? [];

function sampleMark(x: number, y: number): PixelRole {
  let hit: PixelRole = "bg";
  for (const shape of MARK_SHAPES) {
    if (shape.kind === "polygon") {
      if (pointInPolygon(x, y, shape.points)) {
        hit = shape.role;
      }
    } else if (shape.id === "beak") {
      if (pointInPolygon(x, y, BEAK_OUTER)) {
        hit = shape.role;
      }
    }
  }
  if (pointInEye(x, y)) {
    hit = "primary";
  }
  return hit;
}

const ANSI_FG: Readonly<Record<PixelRole, string>> = {
  bg: "\x1b[38;2;15;17;21m",
  primary: "\x1b[38;2;255;255;255m",
  secondary: "\x1b[38;2;162;170;182m",
  accent: "\x1b[38;2;217;83;30m",
};

const ANSI_BG: Readonly<Record<PixelRole, string>> = {
  bg: "\x1b[48;2;15;17;21m",
  primary: "\x1b[48;2;255;255;255m",
  secondary: "\x1b[48;2;162;170;182m",
  accent: "\x1b[48;2;217;83;30m",
};

const RESET = "\x1b[0m";

/**
 * Render the Harpia mark as crisp Unicode half-block terminal art (either
 * ANSI 24-bit Truecolor or plain ASCII/Unicode monochrome).
 */
export function renderTerminalMark(
  options: { readonly width?: number; readonly color?: boolean } = {},
): string {
  const cols = options.width ?? 36;
  const color = options.color ?? true;
  const rows = Math.round(cols * 0.56);
  const xMin = 150;
  const xMax = 850;
  const yMin = 95;
  const yMax = 895;
  const lines: string[] = [];

  for (let r = 0; r < rows; r += 1) {
    let line = "";
    const yTop = yMin + ((r * 2 + 0.5) / (rows * 2)) * (yMax - yMin);
    const yBot = yMin + ((r * 2 + 1.5) / (rows * 2)) * (yMax - yMin);

    for (let c = 0; c < cols; c += 1) {
      const x = xMin + ((c + 0.5) / cols) * (xMax - xMin);
      const top = sampleMark(x, yTop);
      const bot = sampleMark(x, yBot);

      if (color) {
        if (top === "bg" && bot === "bg") {
          line += " ";
        } else if (top === bot) {
          line += `${ANSI_FG[top]}█${RESET}`;
        } else if (top === "bg") {
          line += `${ANSI_FG[bot]}▄${RESET}`;
        } else if (bot === "bg") {
          line += `${ANSI_FG[top]}▀${RESET}`;
        } else {
          line += `${ANSI_FG[top]}${ANSI_BG[bot]}▀${RESET}`;
        }
      } else {
        const topOn = top !== "bg";
        const botOn = bot !== "bg";
        line += topOn && botOn ? "█" : topOn ? "▀" : botOn ? "▄" : " ";
      }
    }
    lines.push(line.replace(/\s+$/, ""));
  }

  return lines.join("\n");
}
