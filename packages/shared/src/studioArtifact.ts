import * as Predicate from "effect/Predicate";

export const STUDIO_ARTIFACT_OUTPUT_KEY = "studioArtifact" as const;

export const STUDIO_UI_INSPECT_TOOL_NAME = "studio_ui_inspect" as const;
export const STUDIO_UI_RENDER_TOOL_NAME = "studio_ui_render" as const;
export const STUDIO_UI_LINT_TOOL_NAME = "studio_ui_lint" as const;
export const STUDIO_DB_INTROSPECT_TOOL_NAME = "studio_db_introspect" as const;
export const STUDIO_DB_DIAGRAM_TOOL_NAME = "studio_db_diagram" as const;

export const STUDIO_ARTIFACT_TOOL_NAMES = new Set<string>([
  STUDIO_UI_RENDER_TOOL_NAME,
  STUDIO_DB_DIAGRAM_TOOL_NAME,
]);

export type StudioArtifactDomain = "ui" | "db";

export interface StudioArtifactSummary {
  readonly variantCount?: number;
  readonly lintErrors?: number;
  readonly lintWarnings?: number;
  readonly tableCount?: number;
  readonly addedTables?: number;
  readonly modifiedTables?: number;
  readonly removedTables?: number;
  readonly riskHighCount?: number;
  readonly riskMediumCount?: number;
}

/**
 * Compact reference stored inside a dynamic_tool turn item (always <1 KB).
 * Full domain manifests are stored as thread-scoped JSON attachments and fetched lazily over HTTP.
 */
export interface StudioArtifactReference {
  readonly schemaVersion: 1;
  readonly artifactId: string;
  readonly revision: number;
  readonly domain: StudioArtifactDomain;
  readonly title: string;
  readonly subtitle?: string;
  readonly manifestAttachmentId: string;
  readonly variantAttachmentIds?: ReadonlyArray<string>;
  readonly summary?: StudioArtifactSummary;
}

export const STUDIO_BRIDGE_METHODS = {
  setTheme: "harpia/studio/set-theme",
  setState: "harpia/studio/set-state",
  setDiffHighlight: "harpia/studio/set-diff-highlight",
  replay: "harpia/studio/replay",
} as const;

/**
 * Tiny host-to-iframe bridge injected into UI Studio artifacts so the native Harpia toolbar
 * can switch theme, mock state / Break-UI fixture, diff highlight, and replay animations live.
 */
export const STUDIO_UI_BRIDGE_SCRIPT = `<script>(function(){
if(window.__harpiaStudioBridge)return;window.__harpiaStudioBridge=true;
function applyTheme(mode){
  var el=document.documentElement;
  el.dataset.harpiaTheme=mode;
  el.dataset.theme=mode;
  el.classList.remove("app-dark","app-light","dark","light");
  el.classList.add(mode==="light"?"app-light":"app-dark",mode==="light"?"light":"dark");
  if(document.body){
    document.body.dataset.theme=mode;
    document.body.classList.remove("app-dark","app-light","dark","light");
    document.body.classList.add(mode==="light"?"app-light":"app-dark",mode==="light"?"light":"dark");
  }
  window.dispatchEvent(new CustomEvent("harpia:theme",{detail:{mode:mode}}));
}
function applyState(stateName,fixture){
  document.documentElement.dataset.harpiaState=stateName||"default";
  if(typeof window.__harpiaSetState==="function"){
    try{window.__harpiaSetState(stateName,fixture);}catch(_){}
  }
  window.dispatchEvent(new CustomEvent("harpia:state",{detail:{state:stateName,fixture:fixture}}));
}
function applyDiffHighlight(enabled){
  document.documentElement.classList.toggle("harpia-diff-highlight",Boolean(enabled));
}
window.addEventListener("message",function(ev){
  var msg=ev&&ev.data;
  if(!msg||msg.jsonrpc!=="2.0"||typeof msg.method!=="string")return;
  var p=msg.params||{};
  if(msg.method==="${STUDIO_BRIDGE_METHODS.setTheme}")applyTheme(p.mode==="light"?"light":"dark");
  else if(msg.method==="${STUDIO_BRIDGE_METHODS.setState}")applyState(p.state,p.fixture);
  else if(msg.method==="${STUDIO_BRIDGE_METHODS.setDiffHighlight}")applyDiffHighlight(p.enabled);
  else if(msg.method==="${STUDIO_BRIDGE_METHODS.replay}")window.dispatchEvent(new CustomEvent("harpia:replay"));
});
})();</script><style id="harpia-studio-reset">
*{scrollbar-width:none !important;}
*::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}
html{padding:0 !important;margin:0 !important;width:100% !important;height:100% !important;min-height:100% !important;background:transparent !important;overflow-x:hidden !important;}
body{margin:0 !important;padding:0 !important;width:100% !important;min-height:100% !important;display:flex !important;flex-direction:column !important;}
body > div:first-of-type,body > main:first-of-type,body > section:first-of-type,body > #app,body > #root{flex:1 0 auto !important;min-height:100% !important;max-width:100% !important;}
.harpia-diff-highlight [data-harpia-changed-region="true"],
.harpia-diff-highlight [data-harpia-changed-region="true"] > *{
  outline:2px solid #d9531e !important;
  outline-offset:2px !important;
  box-shadow:0 0 0 4px rgba(217,83,30,0.18) !important;
}
</style>`;

const MAX_STRING_LEN = 256;
const MAX_VARIANTS = 12;

function readOptionalInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readShortString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_STRING_LEN ? trimmed : undefined;
}

export function readStudioArtifactReference(value: unknown): StudioArtifactReference | undefined {
  if (!Predicate.isObject(value)) return undefined;
  if (value.schemaVersion !== 1) return undefined;
  const artifactId = readShortString(value.artifactId);
  const title = readShortString(value.title);
  const manifestAttachmentId = readShortString(value.manifestAttachmentId);
  const revision = readOptionalInt(value.revision);
  const domain = value.domain === "ui" || value.domain === "db" ? value.domain : undefined;
  if (
    artifactId === undefined ||
    title === undefined ||
    manifestAttachmentId === undefined ||
    revision === undefined ||
    revision < 1 ||
    domain === undefined
  ) {
    return undefined;
  }

  const subtitle = readShortString(value.subtitle);
  let variantAttachmentIds: ReadonlyArray<string> | undefined;
  if (
    Array.isArray(value.variantAttachmentIds) &&
    value.variantAttachmentIds.length <= MAX_VARIANTS
  ) {
    const ids: string[] = [];
    let valid = true;
    for (const rawId of value.variantAttachmentIds) {
      const id = readShortString(rawId);
      if (id === undefined) {
        valid = false;
        break;
      }
      ids.push(id);
    }
    if (valid && ids.length > 0) variantAttachmentIds = ids;
  }

  let summary: StudioArtifactSummary | undefined;
  if (Predicate.isObject(value.summary)) {
    const s = value.summary;
    const candidate: StudioArtifactSummary = {
      ...(readOptionalInt(s.variantCount) !== undefined
        ? { variantCount: readOptionalInt(s.variantCount)! }
        : {}),
      ...(readOptionalInt(s.lintErrors) !== undefined
        ? { lintErrors: readOptionalInt(s.lintErrors)! }
        : {}),
      ...(readOptionalInt(s.lintWarnings) !== undefined
        ? { lintWarnings: readOptionalInt(s.lintWarnings)! }
        : {}),
      ...(readOptionalInt(s.tableCount) !== undefined
        ? { tableCount: readOptionalInt(s.tableCount)! }
        : {}),
      ...(readOptionalInt(s.addedTables) !== undefined
        ? { addedTables: readOptionalInt(s.addedTables)! }
        : {}),
      ...(readOptionalInt(s.modifiedTables) !== undefined
        ? { modifiedTables: readOptionalInt(s.modifiedTables)! }
        : {}),
      ...(readOptionalInt(s.removedTables) !== undefined
        ? { removedTables: readOptionalInt(s.removedTables)! }
        : {}),
      ...(readOptionalInt(s.riskHighCount) !== undefined
        ? { riskHighCount: readOptionalInt(s.riskHighCount)! }
        : {}),
      ...(readOptionalInt(s.riskMediumCount) !== undefined
        ? { riskMediumCount: readOptionalInt(s.riskMediumCount)! }
        : {}),
    };
    if (Object.keys(candidate).length > 0) summary = candidate;
  }

  return {
    schemaVersion: 1,
    artifactId,
    revision,
    domain,
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    manifestAttachmentId,
    ...(variantAttachmentIds !== undefined ? { variantAttachmentIds } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}
