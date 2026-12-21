import { isLocalEditorFileUrl, LOCAL_FILE_LINK_SCHEMES } from "@harpia/contracts";
import type { Root } from "hast";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";

import { CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES } from "./codexArtifactTemplates.ts";
import {
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
  parseMarkdownSandboxFileLink,
} from "./markdownLinks.ts";
import { THREAD_LINK_PROTOCOL } from "./threadLinks.ts";

type MarkdownImageHastNode = {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownImageHastNode[];
};

function meaningfulHastChildren(node: MarkdownImageHastNode): MarkdownImageHastNode[] {
  return (node.children ?? []).filter(
    (child) => !(child.type === "text" && (child as { value?: string }).value?.trim() === ""),
  );
}

const STANDALONE_IMAGE_BLOCKS = new Set([
  "p",
  "div",
  "li",
  "td",
  "th",
  "figure",
  "center",
  "blockquote",
]);

function soleImageDescendant(node: MarkdownImageHastNode): MarkdownImageHastNode | undefined {
  const children = meaningfulHastChildren(node);
  if (children.length !== 1) return undefined;
  const only = children[0];
  if (only?.type !== "element") return undefined;
  if (only.tagName === "img") return only;
  return only.tagName === "a" ||
    only.tagName === "strong" ||
    only.tagName === "em" ||
    only.tagName === "picture"
    ? soleImageDescendant(only)
    : undefined;
}

const BLOCK_ELEMENTS = new Set([
  ...STANDALONE_IMAGE_BLOCKS,
  "address",
  "article",
  "aside",
  "dd",
  "details",
  "dl",
  "dt",
  "figcaption",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "pre",
  "section",
  "summary",
  "table",
  "ul",
]);

const isBlockOrEdge = (node: MarkdownImageHastNode | undefined) =>
  !node || (node.type === "element" && BLOCK_ELEMENTS.has(node.tagName ?? ""));

// A raw-HTML image block between other blocks sits directly under the root, with no paragraph of
// its own; it is standalone when nothing inline shares its line.
function markRootImageBlocks(root: MarkdownImageHastNode) {
  const children = meaningfulHastChildren(root).filter((child) => child.type !== "comment");
  children.forEach((child, index) => {
    if (isBlockOrEdge(child)) return;
    const image = soleImageDescendant({ children: [child] });
    if (image && isBlockOrEdge(children[index - 1]) && isBlockOrEdge(children[index + 1])) {
      image.properties = { ...image.properties, dataStandalone: true };
    }
  });
}

function markStandaloneImages(node: MarkdownImageHastNode) {
  if (node.type === "root") markRootImageBlocks(node);
  else if (node.tagName && STANDALONE_IMAGE_BLOCKS.has(node.tagName)) {
    const image = soleImageDescendant(node);
    if (image) image.properties = { ...image.properties, dataStandalone: true };
  }
  node.children?.forEach((child) => {
    if (child.type === "element") markStandaloneImages(child);
  });
}

const COLOR_SCHEME_MEDIA =
  /^[\t\n\f\r ]*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)[\t\n\f\r ]*$/i;
const FIRST_SRCSET_URL = /^[\t\n\f\r ]*([^\t\n\f\r ]+)/;

function normalizeUrlScheme(url: string): string {
  return url.replace(/^(?:https?|file):/i, (scheme) => scheme.toLowerCase());
}

/**
 * The renderer resolves an `<img>`'s `src` (workspace files, host media) but never a `<source>`'s
 * `srcset`, which would load unresolved whenever its media matched. A color-scheme source moves
 * onto the `<img>` for the renderer to pick by theme; every source is then dropped.
 */
function moveColorSchemeSourcesToImage(picture: MarkdownImageHastNode) {
  if (!picture.children) return;
  const image = picture.children.find((child) => child.tagName === "img");
  for (const source of picture.children) {
    if (source.tagName !== "source" || !image) continue;
    const media = source.properties?.media;
    const scheme = typeof media === "string" ? COLOR_SCHEME_MEDIA.exec(media)?.[1] : undefined;
    const srcSet = source.properties?.srcSet;
    const candidate = Array.isArray(srcSet) ? srcSet[0] : srcSet;
    // HTML srcset splits URLs on ASCII whitespace only, so U+00A0 in filenames stays intact.
    const url =
      typeof candidate === "string"
        ? (FIRST_SRCSET_URL.exec(candidate)?.[1]?.replace(/,+$/, "") ?? "")
        : "";
    const key = scheme?.toLowerCase() === "dark" ? "dataDarkSrc" : "dataLightSrc";
    // As in a browser, the first source that matches a scheme is the one shown.
    if (scheme && url && image.properties?.[key] === undefined) {
      // The sanitizer reads a drive letter as a protocol; as a file URL it resolves to the same path.
      const value = isWindowsDrivePathHref(url) ? `file:///${url.replaceAll("\\", "/")}` : url;
      image.properties = { ...image.properties, [key]: value };
    }
  }
  picture.children = picture.children.filter((child) => child.tagName !== "source");
}

export function rehypePreserveImageSourceMeta() {
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const src = node.properties?.src;
      const title = node.properties?.title;
      if (node.type === "element" && node.tagName === "picture") {
        moveColorSchemeSourcesToImage(node);
      }
      if (node.type === "element" && node.tagName === "agent-embed" && typeof src === "string") {
        node.properties = {
          ...node.properties,
          src: normalizeUrlScheme(src),
        };
      }
      if (node.type === "element" && node.tagName === "img") {
        node.properties = {
          ...node.properties,
          ...(typeof src === "string" && isWindowsDrivePathHref(src) ? { dataLocalSrc: src } : {}),
          ...(typeof title === "string" ? { dataMarkdownTitle: title } : {}),
        };
        for (const key of ["src", "dataDarkSrc", "dataLightSrc"]) {
          const value = node.properties[key];
          if (typeof value === "string") node.properties[key] = normalizeUrlScheme(value);
        }
      }
      node.children?.forEach(visit);
    };

    visit(tree);
    markStandaloneImages(tree);
  };
}

const IMAGE_SRC_PROTOCOLS = [...(defaultSchema.protocols?.src ?? []), "file", "harpia-context"];
const NORMALIZED_HREF_SCHEMES = new Set([
  ...(defaultSchema.protocols?.href ?? []),
  "file",
  "customization",
  "sidecar",
]);

// The sanitizer compares schemes case-sensitively, so lowercase accepted link schemes first.
function normalizeHrefScheme(href: string): string {
  return href.replace(/^([a-z][a-z0-9+.-]*):/i, (match, scheme: string) => {
    const lower = scheme.toLowerCase();
    return NORMALIZED_HREF_SCHEMES.has(lower) ? `${lower}:` : match;
  });
}

function normalizeLocalFileHref(href: string): string {
  if (/^sandbox:/i.test(href)) {
    return parseMarkdownSandboxFileLink(href) ? href.replace(/^sandbox:/i, "sandbox:") : "";
  }
  try {
    const url = new URL(href);
    return isLocalEditorFileUrl(url) ? url.href : href;
  } catch {
    // Not an absolute URL; the sanitizer decides.
    return href;
  }
}

export function rehypeNormalizeLocalFileLinks() {
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const href = node.properties?.href;
      if (node.type === "element" && node.tagName === "a" && typeof href === "string") {
        const normalized = normalizeLocalFileHref(normalizeHrefScheme(href));
        if (normalized !== href) node.properties = { ...node.properties, href: normalized };
      }
      node.children?.forEach(visit);
    };

    visit(tree);
  };
}

export const CHAT_MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), "agent-embed", "plugin-card"],
  attributes: {
    ...defaultSchema.attributes,
    "*": (defaultSchema.attributes?.["*"] ?? []).filter((attribute) => attribute !== "title"),
    "agent-embed": ["src", "title", "height"],
    "plugin-card": ["catalogId", "catalogid", "catalog-id", "name", "description", "status"],
    // Fence languages plus the two math classes the web chat's math plugin emits.
    code: [
      ["className", /^language-./, "math-inline", "math-display"],
      "dataCodeMeta",
      "dataInlineCode",
    ],
    blockquote: [...(defaultSchema.attributes?.blockquote ?? []), "dataAlert"],
    // Spaces typed at the start of a user's line (keepLeadingWhitespace).
    span: [...(defaultSchema.attributes?.span ?? []), "dataLeadingWhitespace"],
    div: [...(defaultSchema.attributes?.div ?? []), ...CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES],
    a: [...(defaultSchema.attributes?.a ?? []), "dataPullRequestAutolink"],
    img: [
      ...(defaultSchema.attributes?.img ?? []),
      "dataDarkSrc",
      "dataLightSrc",
      "dataLocalSrc",
      "dataMarkdownTitle",
      "dataStandalone",
    ],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [
      ...(defaultSchema.protocols?.href ?? []),
      "file",
      "sandbox",
      "harpia-citation",
      "harpia-context",
      "customization",
      "sidecar",
      THREAD_LINK_PROTOCOL,
      // Scheme only: the renderer's URL transform checks the rest of the link shape.
      ...LOCAL_FILE_LINK_SCHEMES,
    ],
    src: IMAGE_SRC_PROTOCOLS,
    dataDarkSrc: IMAGE_SRC_PROTOCOLS,
    dataLightSrc: IMAGE_SRC_PROTOCOLS,
  },
} satisfies Schema;

/** Sanitizes one tree with the chat's schema, as the last rehype plugin does. */
export const sanitizeChatHast = (tree: Root): Root =>
  sanitize(tree, CHAT_MARKDOWN_SANITIZE_SCHEMA) as Root;

export type ChatMarkdownImageProperties = {
  readonly src?: unknown;
  readonly dataLocalSrc?: unknown;
  readonly dataDarkSrc?: unknown;
  readonly dataLightSrc?: unknown;
};

/** Keep the authored path for file links and normalize Windows separators for classification. */
export function chatMarkdownImageSource(
  properties?: ChatMarkdownImageProperties,
  theme?: "dark" | "light",
) {
  const themeSrc =
    theme === undefined
      ? undefined
      : properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"];
  const localSrc = typeof themeSrc === "string" ? undefined : properties?.dataLocalSrc;
  const source =
    typeof themeSrc === "string"
      ? themeSrc
      : typeof localSrc === "string"
        ? localSrc
        : properties?.src;
  if (typeof source !== "string") return null;
  const authoredSrc = normalizeMarkdownLinkDestination(source);
  return {
    authoredSrc,
    classifiedSrc: typeof localSrc === "string" ? authoredSrc.replaceAll("\\", "/") : authoredSrc,
  };
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const HTML_EXTENSION_PATTERN = /\.html?$/i;

function hasParentTraversal(rawPath: string): boolean {
  return rawPath
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => segment === "..");
}

function safeDecodeUriComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function parseAntigravityCustomizationHref(href: string): { path: string } | null {
  const trimmed = href.trim();
  const match = /^customization:\/\/(.+)$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const decoded = safeDecodeUriComponent(match[1]) ?? match[1];
  const path = decoded.trim();
  if (!path || CONTROL_CHAR_PATTERN.test(path)) return null;
  return { path };
}

export function parseAntigravitySidecarHref(href: string): { target: string } | null {
  const trimmed = href.trim();
  const match = /^sidecar:\/\/(.+)$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const decoded = safeDecodeUriComponent(match[1]) ?? match[1];
  const target = decoded.trim().replace(/^\/+|\/+$/g, "");
  if (!target || CONTROL_CHAR_PATTERN.test(target)) return null;
  return { target };
}

export function normalizeAgentEmbedSrc(
  src: string,
): { kind: "local-html"; path: string } | { kind: "unsupported"; raw: string } | null {
  const trimmed = src.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) return null;

  if (/^file:/i.test(trimmed)) {
    const rawWithoutScheme = trimmed.replace(/^file:/i, "");
    const decodedRaw = safeDecodeUriComponent(rawWithoutScheme);
    if (
      decodedRaw === null ||
      hasParentTraversal(rawWithoutScheme) ||
      hasParentTraversal(decodedRaw)
    ) {
      return null;
    }
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost")) {
      return null;
    }
    const decodedPathname = safeDecodeUriComponent(url.pathname);
    if (
      decodedPathname === null ||
      CONTROL_CHAR_PATTERN.test(decodedPathname) ||
      hasParentTraversal(decodedPathname)
    ) {
      return null;
    }
    const normalizedPath = decodedPathname.replaceAll("\\", "/");
    if (!normalizedPath || normalizedPath === "/") return null;
    return HTML_EXTENSION_PATTERN.test(normalizedPath)
      ? { kind: "local-html", path: normalizedPath }
      : { kind: "unsupported", raw: trimmed };
  }

  if (trimmed.startsWith("//") || SCHEME_PATTERN.test(trimmed)) {
    return null;
  }

  const rawPath = trimmed.split(/[?#]/, 1)[0] ?? "";
  const decodedPath = safeDecodeUriComponent(rawPath);
  if (
    decodedPath === null ||
    CONTROL_CHAR_PATTERN.test(decodedPath) ||
    hasParentTraversal(rawPath) ||
    hasParentTraversal(decodedPath)
  ) {
    return null;
  }

  const normalizedPath = decodedPath.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!normalizedPath || normalizedPath === ".") return null;

  return HTML_EXTENSION_PATTERN.test(normalizedPath)
    ? { kind: "local-html", path: normalizedPath }
    : { kind: "unsupported", raw: trimmed };
}
