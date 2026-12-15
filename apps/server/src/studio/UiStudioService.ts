// oxlint-disable-next-line effecttsgo/node-builtin-import -- Source inspection walks local workspace imports synchronously.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Source inspection walks local workspace imports synchronously.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Source inspection walks local workspace imports synchronously.
import * as NodePath from "node:path";

import {
  type StudioLintReport,
  type StudioUiInspectResult,
  StudioUiManifest,
  type StudioUiStatePreset,
  type StudioUiThemeMode,
  type StudioUiVariantSpec,
  type StudioUiViewportPreset,
  type ThreadId,
} from "@harpia/contracts";
import {
  STUDIO_UI_BRIDGE_SCRIPT,
  type StudioArtifactReference,
} from "@harpia/shared/studioArtifact";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import { loadStudioGuidelines } from "./StudioGuidelines.ts";
import { buildIconSprite, discoverIconNames } from "./UiIconExtractor.ts";
import { BREAK_UI_FIXTURE_PACK, lintUiSources } from "./UiLint.ts";

export class StudioUiError extends Schema.TaggedError<StudioUiError>()("StudioUiError", {
  code: Schema.Literals(["invalid_request", "region_lock_violation", "io_error", "render_error"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface StudioUiRenderVariantInput {
  readonly id?: string | undefined;
  readonly label: string;
  readonly description?: string | undefined;
  readonly html?: string | undefined;
  readonly regionPatches?: Readonly<Record<string, string>> | undefined;
}

export interface StudioUiRenderInput {
  readonly threadId: ThreadId;
  readonly workspaceRoot?: string | null | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly artifactId?: string | undefined;
  readonly revision?: number | undefined;
  readonly viewport?: StudioUiViewportPreset | undefined;
  readonly theme?: StudioUiThemeMode | undefined;
  readonly height?: number | undefined;
  readonly baseHtml?: string | undefined;
  readonly allowedRegions?: ReadonlyArray<string> | undefined;
  readonly variants?: ReadonlyArray<StudioUiRenderVariantInput> | undefined;
  readonly states?:
    | ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly fixture?: unknown;
      }>
    | undefined;
  readonly includeBreakUi?: boolean | undefined;
  readonly sourceFiles?: ReadonlyArray<string> | undefined;
  readonly extraIcons?: ReadonlyArray<string> | undefined;
  readonly localImages?: boolean | undefined;
}

export interface StudioUiRenderResult {
  readonly reference: StudioArtifactReference;
  readonly manifest: StudioUiManifest;
}

const VIEWPORT_DEFAULT_HEIGHT: Readonly<Record<StudioUiViewportPreset, number>> = {
  mobile: 844,
  compact: 720,
  tablet: 760,
  desktop: 680,
};

const REGION_OPEN_RE = /<!--\s*@harpia-region:([a-zA-Z0-9._-]+)\s*-->/g;

function extractRegionIds(html: string): ReadonlyArray<string> {
  const ids = new Set<string>();
  for (const match of html.matchAll(REGION_OPEN_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

/**
 * Applies surgical region patches to `baseHtml`, enforcing fail-closed `allowedRegions`
 * so untouched regions remain byte-identical to baseline.
 */
export function applyRegionPatches(
  baseHtml: string,
  patches: Readonly<Record<string, string>>,
  allowedRegions?: ReadonlyArray<string>,
):
  | { readonly html: string; readonly changedRegions: ReadonlyArray<string> }
  | { readonly error: string } {
  const allowedSet = allowedRegions && allowedRegions.length > 0 ? new Set(allowedRegions) : null;
  let output = baseHtml;
  const changedRegions: Array<string> = [];

  for (const [regionId, replacement] of Object.entries(patches)) {
    if (allowedSet !== null && !allowedSet.has(regionId)) {
      return {
        error: `Region "${regionId}" is locked (allowedRegions: ${[...allowedSet].join(", ")}).`,
      };
    }
    const escapedId = regionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const spanRe = new RegExp(
      `(<!--\\s*@harpia-region:${escapedId}\\s*-->)[\\s\\S]*?(<!--\\s*@\\/harpia-region:${escapedId}\\s*-->)`,
    );
    if (!spanRe.test(output)) {
      return {
        error: `Region marker "<!-- @harpia-region:${regionId} -->...<!-- @/harpia-region:${regionId} -->" not found in baseHtml.`,
      };
    }
    output = output.replace(
      spanRe,
      `$1<div data-harpia-changed-region="true" data-harpia-region="${regionId}" style="display:contents">${replacement}</div>$2`,
    );
    changedRegions.push(regionId);
  }

  return { html: output, changedRegions };
}

function sanitizeJsonForInlineScript(data: unknown): string {
  return JSON.stringify(data ?? {})
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function compileVariantHtml(input: {
  readonly rawHtml: string;
  readonly iconSprite: string;
  readonly defaultFixture: unknown;
  readonly defaultTheme: StudioUiThemeMode;
  readonly defaultStateId: string;
}): string {
  let html = input.rawHtml;

  if (input.iconSprite.length > 0) {
    if (html.includes("<!--__UI_SHOW_ICONS__-->")) {
      html = html.replace("<!--__UI_SHOW_ICONS__-->", input.iconSprite);
    } else if (/<body\b[^>]*>/i.test(html)) {
      html = html.replace(/<body\b[^>]*>/i, (tag) => `${tag}${input.iconSprite}`);
    } else {
      html = `${input.iconSprite}${html}`;
    }
  }

  if (html.includes("/*__UI_SHOW_DATA__*/")) {
    const safeJson = sanitizeJsonForInlineScript(input.defaultFixture);
    html = html.replace(/\/\*__UI_SHOW_DATA__\*\/\s*(?:\{\}|\[\]|null)?/, safeJson);
  }

  const safeDefaultState = sanitizeJsonForInlineScript(input.defaultStateId);
  const themeBoot = `<script>document.documentElement.dataset.harpiaTheme="${input.defaultTheme}";document.documentElement.dataset.theme="${input.defaultTheme}";document.documentElement.dataset.harpiaState=${safeDefaultState};document.documentElement.classList.add("${input.defaultTheme === "light" ? "app-light" : "app-dark"}","${input.defaultTheme}");</script>`;
  const injection = `${themeBoot}${STUDIO_UI_BRIDGE_SCRIPT}`;
  if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, `${injection}</head>`);
  } else if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, `${injection}</body>`);
  } else {
    html = `<!doctype html><html><head><meta charset="utf-8">${injection}</head><body>${html}</body></html>`;
  }

  return html;
}

function detectFramework(
  entryPath: string,
  contents: ReadonlyArray<string>,
): StudioUiInspectResult["framework"] {
  const joined = contents.join("\n");
  if (/from\s+["']react-native["']|@expo\/vector-icons|expo-router/.test(joined)) {
    return "react-native-expo";
  }
  if (/@Component\s*\(|@angular\/core/.test(joined) || entryPath.endsWith(".component.ts")) {
    return "angular";
  }
  if (entryPath.endsWith(".vue") || /from\s+["']vue["']/.test(joined)) return "vue";
  if (entryPath.endsWith(".svelte")) return "svelte";
  if (entryPath.endsWith(".html") || entryPath.endsWith(".htm")) return "html";
  if (/from\s+["']react["']|\.tsx$|\.jsx$/.test(joined + entryPath)) return "react-web";
  return "unknown";
}

function extractCssTokens(text: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of text.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;}\n]+);/g)) {
    const name = match[1]?.trim();
    const val = match[2]?.trim();
    if (name && val && Object.keys(tokens).length < 64) {
      tokens[name] = val;
    }
  }
  return tokens;
}

function inspectScreenSync(
  entryFile: string,
  workspaceRoot?: string | null,
): StudioUiInspectResult {
  const resolvedEntry = NodePath.isAbsolute(entryFile)
    ? entryFile
    : workspaceRoot
      ? NodePath.resolve(workspaceRoot, entryFile)
      : NodePath.resolve(entryFile);

  const visited = new Set<string>();
  const queue: Array<{ readonly path: string; readonly depth: number }> = [
    { path: resolvedEntry, depth: 0 },
  ];
  const contents: Array<string> = [];
  const detectedIcons = new Set<string>();
  const detectedIconPacks = new Set<string>();
  const detectedRegions = new Set<string>();
  const lightTokens: Record<string, string> = {};
  const darkTokens: Record<string, string> = {};

  const extensions = ["", ".tsx", ".ts", ".jsx", ".js", ".css", ".scss", ".html"];

  while (queue.length > 0 && visited.size < 24) {
    const current = queue.shift()!;
    if (visited.has(current.path)) continue;
    if (!NodeFS.existsSync(current.path)) continue;
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.statSync(current.path);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 512_000) continue;
    visited.add(current.path);

    let text: string;
    try {
      text = NodeFS.readFileSync(current.path, "utf8");
    } catch {
      continue;
    }
    contents.push(text);

    for (const regionId of extractRegionIds(text)) detectedRegions.add(regionId);
    for (const match of text.matchAll(
      /from\s+["'](@expo\/vector-icons[^"']*|lucide-[a-z-]+)["']/g,
    )) {
      if (match[1]) detectedIconPacks.add(match[1]);
    }
    for (const match of text.matchAll(/\b([A-Z][a-zA-Z0-9]+Icon)\b/g)) {
      if (match[1]) detectedIcons.add(match[1]);
    }
    for (const match of text.matchAll(/\bname\s*=\s*["']([a-z0-9-]+)["']/g)) {
      if (match[1] && match[1].length <= 40) detectedIcons.add(match[1]);
    }

    const tokens = extractCssTokens(text);
    const isDark = /\.dark\b|app-dark|darkTheme/i.test(text);
    for (const [k, v] of Object.entries(tokens)) {
      if (isDark) darkTokens[k] = v;
      else lightTokens[k] = v;
    }

    if (current.depth < 2) {
      const dir = NodePath.dirname(current.path);
      for (const imp of text.matchAll(/(?:import|from)\s+["'](\.[^"']+)["']/g)) {
        const rel = imp[1];
        if (!rel) continue;
        for (const ext of extensions) {
          const candidate = NodePath.resolve(dir, `${rel}${ext}`);
          if (NodeFS.existsSync(candidate) && !visited.has(candidate)) {
            queue.push({ path: candidate, depth: current.depth + 1 });
            break;
          }
        }
      }
      // Companion Angular template / stylesheet
      if (current.path.endsWith(".component.ts")) {
        const stem = current.path.slice(0, -3);
        for (const ext of [".html", ".scss", ".css"]) {
          const companion = `${stem}${ext}`;
          if (NodeFS.existsSync(companion) && !visited.has(companion)) {
            queue.push({ path: companion, depth: current.depth + 1 });
          }
        }
      }
    }
  }

  const framework = detectFramework(resolvedEntry, contents);
  const joined = contents.join("\n");
  const suggestedStates = ["default"];
  if (/loading|isPending|skeleton/i.test(joined)) suggestedStates.push("loading");
  if (/empty|no\s+results|length\s*===\s*0/i.test(joined)) suggestedStates.push("empty");
  if (/error|failed|retry/i.test(joined)) suggestedStates.push("error");
  if (/offline|queue|sync/i.test(joined)) suggestedStates.push("offline");

  return {
    entryFile: resolvedEntry,
    framework,
    relatedFiles: [...visited],
    detectedIcons: [...detectedIcons].slice(0, 64),
    detectedIconPacks: [...detectedIconPacks],
    detectedRegions: [...detectedRegions],
    themeTokens: { light: lightTokens, dark: darkTokens },
    suggestedStates,
    guidelines: loadStudioGuidelines("ui", workspaceRoot),
  };
}

export interface UiStudioServiceShape {
  readonly inspectScreen: (input: {
    readonly entryFile: string;
    readonly workspaceRoot?: string | null;
  }) => Effect.Effect<StudioUiInspectResult, StudioUiError>;
  readonly lint: (input: {
    readonly html?: string;
    readonly files?: ReadonlyArray<string>;
    readonly workspaceRoot?: string | null;
  }) => Effect.Effect<StudioLintReport, StudioUiError>;
  readonly renderArtifact: (
    input: StudioUiRenderInput,
  ) => Effect.Effect<StudioUiRenderResult, StudioUiError>;
}

export class UiStudioService extends Context.Service<UiStudioService, UiStudioServiceShape>()(
  "harpia/studio/UiStudioService",
) {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const htmlRender = yield* HtmlRender.HtmlRender;

  const inspectScreen = Effect.fn("UiStudioService.inspectScreen")(function* (input: {
    readonly entryFile: string;
    readonly workspaceRoot?: string | null;
  }) {
    if (input.entryFile.trim().length === 0) {
      return yield* new StudioUiError({
        code: "invalid_request",
        detail: "entryFile is required.",
      });
    }
    return yield* Effect.sync(() => inspectScreenSync(input.entryFile, input.workspaceRoot));
  });

  const lint = Effect.fn("UiStudioService.lint")(function* (input: {
    readonly html?: string;
    readonly files?: ReadonlyArray<string>;
    readonly workspaceRoot?: string | null;
  }) {
    const sources: Array<{ readonly file?: string; readonly content: string }> = [];
    if (input.html !== undefined && input.html.trim().length > 0) {
      sources.push({ file: "inline.html", content: input.html });
    }
    for (const rawPath of input.files ?? []) {
      const resolved = NodePath.isAbsolute(rawPath)
        ? rawPath
        : input.workspaceRoot
          ? NodePath.resolve(input.workspaceRoot, rawPath)
          : NodePath.resolve(rawPath);
      const exists = yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;
      const content = yield* fs.readFileString(resolved).pipe(Effect.orElseSucceed(() => ""));
      if (content.length > 0) {
        sources.push({ file: resolved, content });
      }
    }
    return lintUiSources(sources);
  });

  const renderArtifact = Effect.fn("UiStudioService.renderArtifact")(function* (
    input: StudioUiRenderInput,
  ) {
    const viewport: StudioUiViewportPreset = input.viewport ?? "desktop";
    const defaultTheme: StudioUiThemeMode = input.theme ?? "dark";
    const defaultHeight = input.height ?? VIEWPORT_DEFAULT_HEIGHT[viewport];
    const artifactId = input.artifactId?.trim() || `ui-${NodeCrypto.randomUUID().slice(0, 12)}`;
    const revision = Math.max(1, Math.trunc(input.revision ?? 1));

    const states: Array<StudioUiStatePreset> = (input.states ?? []).map((state) => ({
      id: state.id,
      label: state.label,
      ...(state.fixture !== undefined ? { fixture: state.fixture } : {}),
    }));
    if (states.length === 0) {
      states.push({ id: "default", label: "Default" });
    }
    if (input.includeBreakUi !== false && !states.some((s) => s.isBreakUi === true)) {
      states.push({
        id: "break-ui",
        label: "Break UI",
        isBreakUi: true,
        fixture: BREAK_UI_FIXTURE_PACK,
      });
    }

    const rawVariants: Array<{
      readonly id: string;
      readonly label: string;
      readonly description?: string;
      readonly isBaseline: boolean;
      readonly html: string;
      readonly changedRegions: ReadonlyArray<string>;
    }> = [];

    if (input.baseHtml && input.baseHtml.trim().length > 0) {
      rawVariants.push({
        id: "baseline",
        label: input.variants && input.variants.length > 0 ? "0. Baseline" : input.title,
        isBaseline: true,
        html: input.baseHtml,
        changedRegions: [],
      });
    }

    for (let idx = 0; idx < (input.variants ?? []).length; idx += 1) {
      const variant = input.variants![idx]!;
      const variantId = variant.id?.trim() || `v${idx + 1}`;
      if (variant.regionPatches && Object.keys(variant.regionPatches).length > 0) {
        if (!input.baseHtml) {
          return yield* new StudioUiError({
            code: "invalid_request",
            detail: `Variant "${variant.label}" uses regionPatches but baseHtml was not provided.`,
          });
        }
        const patched = applyRegionPatches(
          input.baseHtml,
          variant.regionPatches,
          input.allowedRegions,
        );
        if ("error" in patched) {
          return yield* new StudioUiError({
            code: "region_lock_violation",
            detail: patched.error,
          });
        }
        rawVariants.push({
          id: variantId,
          label: variant.label,
          ...(variant.description !== undefined ? { description: variant.description } : {}),
          isBaseline: false,
          html: patched.html,
          changedRegions: patched.changedRegions,
        });
      } else if (variant.html && variant.html.trim().length > 0) {
        rawVariants.push({
          id: variantId,
          label: variant.label,
          ...(variant.description !== undefined ? { description: variant.description } : {}),
          isBaseline: rawVariants.length === 0,
          html: variant.html,
          changedRegions: [],
        });
      }
    }

    if (rawVariants.length === 0) {
      return yield* new StudioUiError({
        code: "invalid_request",
        detail: "Provide baseHtml or at least one variant with html or regionPatches.",
      });
    }
    if (rawVariants.length > 8) {
      return yield* new StudioUiError({
        code: "invalid_request",
        detail: "A UI Studio artifact supports at most 8 variants (including baseline).",
      });
    }

    const discoveredIcons = [
      ...new Set([
        ...discoverIconNames(
          rawVariants.map((v) => v.html),
          states[0]?.fixture,
        ),
        ...(input.extraIcons ?? []),
      ]),
    ];
    const sprite = buildIconSprite(discoveredIcons, input.workspaceRoot);

    const lintReport = lintUiSources(
      rawVariants.map((variant) => ({ file: `${variant.id}.html`, content: variant.html })),
    );

    const publishedVariants: Array<StudioUiVariantSpec> = [];
    for (const variant of rawVariants) {
      const compiledHtml = compileVariantHtml({
        rawHtml: variant.html,
        iconSprite: sprite.svgSprite,
        defaultFixture: states[0]?.fixture,
        defaultTheme,
        defaultStateId: states[0]?.id ?? "default",
      });
      const published = yield* htmlRender
        .publish({
          html: compiledHtml,
          threadId: input.threadId,
          title: `${input.title} - ${variant.label}`,
          height: defaultHeight,
          localImages: input.localImages === true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new StudioUiError({
                code: "render_error",
                detail: `Failed to publish UI variant "${variant.label}": ${cause.message}`,
              }),
          ),
        );
      publishedVariants.push({
        id: variant.id,
        label: variant.label,
        ...(variant.description !== undefined ? { description: variant.description } : {}),
        isBaseline: variant.isBaseline,
        attachmentId: published.attachmentId,
        height: published.height,
        ...(published.heights !== undefined ? { heights: published.heights } : {}),
        changedRegions: variant.changedRegions,
      });
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const regions = input.baseHtml ? extractRegionIds(input.baseHtml) : [];
    const manifest: StudioUiManifest = {
      schemaVersion: 1,
      domain: "ui",
      artifactId,
      revision,
      title: input.title.trim(),
      ...(input.subtitle !== undefined && input.subtitle.trim().length > 0
        ? { subtitle: input.subtitle.trim() }
        : {}),
      createdAt: nowIso,
      defaultViewport: viewport,
      defaultTheme,
      sourceFiles: [...(input.sourceFiles ?? [])],
      extractedIcons: [...sprite.extractedIcons],
      regions: [...regions],
      variants: publishedVariants,
      states,
      lint: lintReport,
    };

    const manifestAttachmentId = createAttachmentId(input.threadId, "json");
    if (!manifestAttachmentId) {
      return yield* new StudioUiError({
        code: "io_error",
        detail: "Failed to allocate manifest attachment id.",
      });
    }
    const manifestPath = resolveAttachmentRelativePath({
      attachmentsDir: config.attachmentsDir,
      relativePath: `${manifestAttachmentId}.json`,
    });
    if (!manifestPath) {
      return yield* new StudioUiError({
        code: "io_error",
        detail: "Failed to resolve manifest attachment path.",
      });
    }

    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new StudioUiError({
            code: "io_error",
            detail: `Unable to ensure attachments dir: ${cause.message}`,
          }),
      ),
    );
    const encodeUiManifest = Schema.encodeEffect(Schema.fromJsonString(StudioUiManifest));
    const manifestJson = yield* encodeUiManifest(manifest).pipe(
      Effect.mapError(
        (cause) =>
          new StudioUiError({
            code: "io_error",
            detail: `Unable to serialize UI manifest: ${String(cause)}`,
          }),
      ),
    );
    yield* fs.writeFileString(manifestPath, manifestJson).pipe(
      Effect.mapError(
        (cause) =>
          new StudioUiError({
            code: "io_error",
            detail: `Unable to persist UI manifest: ${cause.message}`,
          }),
      ),
    );

    const reference: StudioArtifactReference = {
      schemaVersion: 1,
      artifactId,
      revision,
      domain: "ui",
      title: manifest.title,
      ...(manifest.subtitle !== undefined ? { subtitle: manifest.subtitle } : {}),
      manifestAttachmentId,
      variantAttachmentIds: publishedVariants.map((v) => v.attachmentId),
      summary: {
        variantCount: publishedVariants.length,
        lintErrors: lintReport.errorCount,
        lintWarnings: lintReport.warningCount,
      },
    };

    return { reference, manifest };
  });

  return UiStudioService.of({
    inspectScreen,
    lint,
    renderArtifact,
  });
});

export const layer = Layer.effect(UiStudioService, make);
