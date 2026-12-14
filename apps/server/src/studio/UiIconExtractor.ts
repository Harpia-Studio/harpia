// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous icon sprite extraction from local node_modules.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous icon sprite extraction from local node_modules.
import * as NodePath from "node:path";

const BUILTIN_ICON_PATHS: Readonly<Record<string, string>> = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  "chevron-right": '<path d="m9 18 6-6-6-6"/>',
  "chevron-left": '<path d="m15 18-6-6 6-6"/>',
  "chevron-down": '<path d="m6 9 6 6 6-6"/>',
  "arrow-left": '<path d="m12 19-7-7 7-7M19 12H5"/>',
  "arrow-right": '<path d="M5 12h14m-7-7 7 7-7 7"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2m1 0v14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V6"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z"/>',
  filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  "refresh-cw":
    '<path d="M21 2v6h-6M3 12a9 9 0 0 1 15-6.7L21 8M3 22v-6h6M21 12a9 9 0 0 1-15 6.7L3 16"/>',
  "alert-triangle":
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4M12 17h.01"/>',
  "check-circle": '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  database:
    '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
};

function toKebabCase(name: string): string {
  return name
    .trim()
    .replace(/Icon$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
}

function escapeXmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

/** Discovers icon references across HTML templates (`ic('name')`, `#ic-name`) and JSON fixtures. */
export function discoverIconNames(
  htmlSources: ReadonlyArray<string>,
  fixtureData?: unknown,
): ReadonlyArray<string> {
  const names = new Set<string>();

  for (const html of htmlSources) {
    for (const match of html.matchAll(/\bic\(\s*["']([a-zA-Z0-9_-]+)["']/g)) {
      if (match[1]) names.add(match[1]);
    }
    for (const match of html.matchAll(/href\s*=\s*["']#ic-([a-zA-Z0-9_-]+)["']/g)) {
      if (match[1]) names.add(match[1]);
    }
  }

  const walk = (node: unknown, depth: number): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node === "object") {
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (
          typeof val === "string" &&
          (key === "icon" ||
            key === "activeIcon" ||
            key === "inactiveIcon" ||
            key === "iconName") &&
          /^[a-zA-Z0-9_-]{1,64}$/.test(val)
        ) {
          names.add(val);
        } else if (typeof val === "object") {
          walk(val, depth + 1);
        }
      }
    }
  };
  walk(fixtureData, 0);

  return [...names];
}

const IONICON_TO_LUCIDE_ALIAS: Readonly<Record<string, string>> = {
  people: "users",
  person: "user",
  "person-add": "user-plus",
  "person-circle": "circle-user",
  key: "key-round",
  cube: "package",
  "cube-box": "package",
  construct: "wrench",
  hammer: "hammer",
  build: "wrench",
  megaphone: "megaphone",
  checkbox: "square-check",
  "checkmark-circle": "circle-check",
  checkmark: "check",
  "document-text": "file-text",
  document: "file",
  documents: "files",
  "shield-checkmark": "shield-check",
  chatbubble: "message-circle",
  "chatbubble-ellipses": "message-circle",
  chatbubbles: "messages-square",
  "ellipsis-horizontal": "ellipsis",
  "ellipsis-vertical": "ellipsis-vertical",
  business: "building-2",
  "swap-vertical": "arrow-up-down",
  "swap-horizontal": "arrow-left-right",
  notifications: "bell",
  "notifications-off": "bell-off",
  card: "credit-card",
  cash: "banknote",
  receipt: "receipt-text",
  time: "clock",
  "alert-circle": "circle-alert",
  warning: "triangle-alert",
  "information-circle": "info",
  "help-circle": "circle-help",
  "add-circle": "circle-plus",
  add: "plus",
  close: "x",
  "close-circle": "circle-x",
  create: "square-pen",
  pencil: "pencil",
  "trash-bin": "trash-2",
  options: "sliders-horizontal",
  grid: "layout-grid",
  apps: "layout-grid",
  "log-out": "log-out",
  "log-in": "log-in",
  "lock-closed": "lock",
  "lock-open": "lock-open",
  "qr-code": "qr-code",
  call: "phone",
  videocam: "video",
  camera: "camera",
  image: "image",
  "cloud-offline": "cloud-off",
  "cloud-done": "cloud-check",
  wifi: "wifi",
  "chevron-forward": "chevron-right",
  "chevron-back": "chevron-left",
  "arrow-back": "arrow-left",
  "arrow-forward": "arrow-right",
  enter: "door-open",
  exit: "door-closed",
  "file-tray-full": "inbox",
  "file-tray": "inbox",
  "stats-chart": "bar-chart-3",
  "pie-chart": "pie-chart",
  "trending-up": "trending-up",
  open: "external-link",
  share: "share-2",
  download: "download",
  refresh: "refresh-cw",
  sync: "refresh-cw",
  sparkles: "sparkles",
  star: "star",
  heart: "heart",
  bookmark: "bookmark",
  location: "map-pin",
  navigate: "navigation",
  car: "car",
  bicycle: "bike",
  walk: "footprints",
  accessibility: "accessibility",
  clipboard: "clipboard-list",
  reader: "book-open",
  newspaper: "newspaper",
  folder: "folder",
  "folder-open": "folder-open",
  mail: "mail",
  send: "send",
  attach: "paperclip",
  eye: "eye",
  "eye-off": "eye-off",
  sunny: "sun",
  moon: "moon",
};

function resolveBundledLucideRoot(): string | null {
  let dir = import.meta.dirname;
  for (let i = 0; i < 6; i += 1) {
    const candidate = NodePath.join(dir, "node_modules", "lucide-react", "dist", "esm", "icons");
    if (NodeFS.existsSync(candidate)) return candidate;
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const BUNDLED_LUCIDE_ICONS_DIR = resolveBundledLucideRoot();

function candidateLucideNames(kebabName: string): ReadonlyArray<string> {
  const stripped = kebabName.replace(/-(?:outline|sharp|filled|solid|rounded|regular)$/, "");
  const alias = IONICON_TO_LUCIDE_ALIAS[kebabName] ?? IONICON_TO_LUCIDE_ALIAS[stripped];
  const names = new Set<string>();
  if (alias) names.add(alias);
  names.add(kebabName);
  names.add(stripped);
  return [...names];
}

function parseLucideFile(filePath: string): string | null {
  try {
    if (!NodeFS.existsSync(filePath)) return null;
    const content = NodeFS.readFileSync(filePath, "utf8");
    if (filePath.endsWith(".svg")) {
      const innerMatch = /<svg[^>]*>([\s\S]*?)<\/svg>/i.exec(content);
      if (innerMatch?.[1]) return innerMatch[1].trim();
      return null;
    }
    const elements: Array<string> = [];
    for (const elMatch of content.matchAll(
      /\[\s*["'](path|circle|rect|line|polyline|polygon|ellipse)["']\s*,\s*\{([^}]+)\}\s*\]/g,
    )) {
      const tag = elMatch[1];
      const rawAttrs = elMatch[2] ?? "";
      const attrs: Array<string> = [];
      for (const attrMatch of rawAttrs.matchAll(
        /["']?([a-zA-Z][a-zA-Z0-9-]*)["']?\s*:\s*["']([^"']+)["']/g,
      )) {
        const attrName = attrMatch[1];
        const attrValue = attrMatch[2];
        if (!attrName || attrName === "key" || attrValue === undefined) continue;
        attrs.push(`${attrName}="${escapeXmlAttr(attrValue)}"`);
      }
      if (tag && attrs.length > 0) {
        elements.push(`<${tag} ${attrs.join(" ")}/>`);
      }
    }
    return elements.length > 0 ? elements.join("") : null;
  } catch {
    return null;
  }
}

function findLucideIconSvg(
  workspaceRoot: string | null | undefined,
  kebabName: string,
): string | null {
  for (const name of candidateLucideNames(kebabName)) {
    const candidates: Array<string> = [];
    if (workspaceRoot) {
      candidates.push(
        NodePath.join(workspaceRoot, "node_modules", "lucide-static", "icons", `${name}.svg`),
        NodePath.join(
          workspaceRoot,
          "node_modules",
          "lucide-react",
          "dist",
          "esm",
          "icons",
          `${name}.js`,
        ),
        NodePath.join(
          workspaceRoot,
          "node_modules",
          "lucide-react-native",
          "dist",
          "esm",
          "icons",
          `${name}.js`,
        ),
      );
    }
    if (BUNDLED_LUCIDE_ICONS_DIR) {
      candidates.push(NodePath.join(BUNDLED_LUCIDE_ICONS_DIR, `${name}.js`));
    }
    for (const filePath of candidates) {
      const parsed = parseLucideFile(filePath);
      if (parsed) return parsed;
    }
  }
  return null;
}

export interface ExtractedIconSprite {
  readonly svgSprite: string;
  readonly extractedIcons: ReadonlyArray<string>;
}

/**
 * Builds an inline `<svg style="display:none">` sprite containing `<symbol id="ic-<name>">`
 * extracted from local `node_modules` (Lucide) with clean built-in fallbacks.
 */
export function buildIconSprite(
  iconNames: ReadonlyArray<string>,
  workspaceRoot?: string | null,
): ExtractedIconSprite {
  if (iconNames.length === 0) {
    return { svgSprite: "", extractedIcons: [] };
  }

  const symbols: Array<string> = [];
  const extractedIcons: Array<string> = [];

  for (const rawName of iconNames) {
    const kebab = toKebabCase(rawName);
    const localInner = findLucideIconSvg(workspaceRoot, kebab);
    const inner =
      localInner ??
      BUILTIN_ICON_PATHS[kebab] ??
      BUILTIN_ICON_PATHS[kebab.replace(/-outline$/, "")] ??
      null;
    if (!inner) continue;
    extractedIcons.push(rawName);
    symbols.push(
      `<symbol id="ic-${escapeXmlAttr(rawName)}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</symbol>`,
    );
  }

  if (symbols.length === 0) {
    return { svgSprite: "", extractedIcons: [] };
  }

  return {
    svgSprite: `<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">${symbols.join("")}</svg>`,
    extractedIcons,
  };
}
