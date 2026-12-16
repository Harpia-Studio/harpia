// oxlint-disable effecttsgo/node-builtin-import -- a one-off generator script, not app code.
// Writes the source control host and issue tracker marks Settings shows as bundled SVGs (React
// Nitro has no runtime SVG), from the same artwork apps/mobile draws. A `currentColor` mark is
// written black and drawn as a tinted mask; any other keeps its colors. Run after a mark changes:
//   vp run source-control-icons
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
  type SourceControlIcon,
} from "@harpia/client-runtime/source-control-clients";

// apps/mobile/src/features/settings/components/IssueTrackerSection.tsx's TRACKER_MARKS.
const TRACKER_MARKS: Record<string, { readonly box: number; readonly path: string }> = {
  "github-projects": {
    box: 16,
    path: "M8 0C3.58 0 0 3.58 0 8C0 11.54 2.29 14.53 5.47 15.59C5.87 15.66 6.02 15.42 6.02 15.21C6.02 15.02 6.01 14.39 6.01 13.72C4 14.09 3.48 13.23 3.32 12.78C3.23 12.55 2.84 11.84 2.5 11.65C2.22 11.5 1.82 11.13 2.49 11.12C3.12 11.11 3.57 11.7 3.72 11.94C4.44 13.15 5.59 12.81 6.05 12.6C6.12 12.08 6.33 11.73 6.56 11.53C4.78 11.33 2.92 10.64 2.92 7.58C2.92 6.71 3.23 5.99 3.74 5.43C3.66 5.23 3.38 4.41 3.82 3.31C3.82 3.31 4.49 3.1 6.02 4.13C6.66 3.95 7.34 3.86 8.02 3.86C8.7 3.86 9.38 3.95 10.02 4.13C11.55 3.09 12.22 3.31 12.22 3.31C12.66 4.41 12.38 5.23 12.3 5.43C12.81 5.99 13.12 6.7 13.12 7.58C13.12 10.65 11.25 11.33 9.47 11.53C9.76 11.78 10.01 12.26 10.01 13.01C10.01 14.08 10 14.94 10 15.21C10 15.42 10.15 15.67 10.55 15.59C13.71 14.53 16 11.53 16 8C16 3.58 12.42 0 8 0Z",
  },
  jira: {
    box: 24,
    path: "M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z",
  },
  linear: {
    box: 100,
    path: "M1.225 61.523c-.222-.949.908-1.546 1.597-.857l36.512 36.512c.69.69.092 1.82-.857 1.597C20.15 94.612 5.388 79.85 1.225 61.523ZM.002 46.889a.99.99 0 0 0 .29.76l52.062 52.061a.99.99 0 0 0 .76.29c2.765-.169 5.47-.559 8.1-1.152.75-.169 1.014-1.084.47-1.63L2.784 38.32c-.545-.545-1.46-.28-1.63.47A50.229 50.229 0 0 0 .002 46.89ZM4.472 29.34a.99.99 0 0 0 .208 1.104l64.878 64.877a.99.99 0 0 0 1.104.208 50.293 50.293 0 0 0 5.807-3.132.99.99 0 0 0 .154-1.53L9.135 23.38a.99.99 0 0 0-1.53.154 50.29 50.29 0 0 0-3.132 5.807ZM12.293 18.229c-.309-.309-.334-.803-.045-1.13C21.376 6.626 34.637 0 49.45 0 76.869 0 99.1 22.231 99.1 49.65c0 14.813-6.626 28.074-17.099 37.202-.327.29-.821.264-1.13-.045L12.293 18.23Z",
  },
};

const paint = (value: string | { readonly gradient: string } | undefined) =>
  value === undefined
    ? "none"
    : typeof value === "string"
      ? value === "currentColor"
        ? "#000000"
        : value
      : `url(#${value.gradient})`;

function svg(icon: SourceControlIcon): string {
  const defs = (icon.gradients ?? []).map(
    (gradient) =>
      `<linearGradient id="${gradient.id}" x1="${gradient.x1}" y1="${gradient.y1}" x2="${gradient.x2}" y2="${gradient.y2}"` +
      (gradient.transform ? ` gradientTransform="${gradient.transform}"` : "") +
      ' gradientUnits="userSpaceOnUse">' +
      gradient.stops
        .map(
          (stop) =>
            `<stop offset="${stop.offset}" stop-color="${stop.color}"` +
            (stop.opacity === undefined ? "" : ` stop-opacity="${stop.opacity}"`) +
            "/>",
        )
        .join("") +
      "</linearGradient>",
  );
  const paths = icon.paths.map(
    (path) =>
      `<path d="${path.d}" fill="${paint(path.fill)}"` +
      (path.fillRule ? ` fill-rule="${path.fillRule}"` : "") +
      (path.fillOpacity === undefined ? "" : ` fill-opacity="${path.fillOpacity}"`) +
      (path.stroke ? ` stroke="${paint(path.stroke)}"` : "") +
      (path.strokeWidth === undefined ? "" : ` stroke-width="${path.strokeWidth}"`) +
      "/>",
  );
  const [, , width, height] = icon.viewBox.split(" ");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${icon.viewBox}" width="${width}" height="${height}">` +
    (defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "") +
    paths.join("") +
    "</svg>\n"
  );
}

const marks = new Map<string, SourceControlIcon>();
for (const definition of sourceControlClients.definitions) {
  if (definition.icon) marks.set(definition.kind, definition.icon);
}
for (const [tracker, mark] of Object.entries(TRACKER_MARKS)) {
  marks.set(`tracker-${tracker}`, {
    viewBox: `0 0 ${mark.box} ${mark.box}`,
    paths: [{ d: mark.path, fill: "currentColor" }],
  });
}

const directory = NodePath.join(import.meta.dirname, "../src/features/settings/sourceControlIcons");
NodeFS.rmSync(directory, { recursive: true, force: true });
NodeFS.mkdirSync(directory, { recursive: true });
const imports: string[] = [];
const entries: string[] = [];
for (const [kind, icon] of [...marks].toSorted(([a], [b]) => a.localeCompare(b))) {
  const name = kind.replace(/[^A-Za-z0-9]/g, "");
  NodeFS.writeFileSync(NodePath.join(directory, `${kind}.svg`), svg(icon));
  imports.push(`import ${name} from "./${kind}.svg";`);
  entries.push(
    `  ${JSON.stringify(kind)}: { image: ${name}, tinted: ${isMonochromeSourceControlIcon(icon)} },`,
  );
}
NodeFS.writeFileSync(
  NodePath.join(directory, "index.ts"),
  "// Generated by scripts/source-control-icons.ts.\n" +
    'import type { ImageLoader } from "nitro-ui-renderer/hybrids";\n\n' +
    imports.join("\n") +
    "\n\n/** Host kinds, and `tracker-<kind>` for issue trackers. A tinted mark is drawn as a mask. */\n" +
    "export const sourceControlMarks: Record<string, { image: ImageLoader; tinted: boolean }> = {\n" +
    entries.join("\n") +
    "\n};\n",
);
console.log(`Wrote ${marks.size} source control marks to ${directory}`);
