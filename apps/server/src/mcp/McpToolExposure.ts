import type { McpToolExposureMode } from "@harpia/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Keeps upfront context minimal (~2.5 KB). */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "request_secret",
  "send_to_user",
  TOOL_SEARCH,
]);

const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([...DIRECT_TOOLS, TOOL_CALL]);

const MAX_DETAILED_RESULTS = 8;
const MAX_MORE_MATCHES = 80;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// When a query matches more tools than fit with full schemas, reserve budget for compact moreMatches so large toolkits never vanish.
const MORE_MATCHES_RESERVE_BYTES = 2_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export type ToolCategory =
  | "linear"
  | "issues"
  | "pull_requests"
  | "threads"
  | "projects"
  | "worktrees"
  | "browser"
  | "device"
  | "studio"
  | "collab"
  | "email"
  | "codegraph"
  | "vault"
  | "telemetry"
  | "orchestrator"
  | "files"
  | "environment"
  | "other";

export const BUILT_IN_TOOL_CATEGORIES: ReadonlySet<string> = new Set<ToolCategory>([
  "linear",
  "issues",
  "pull_requests",
  "threads",
  "projects",
  "worktrees",
  "browser",
  "device",
  "studio",
  "collab",
  "email",
  "codegraph",
  "vault",
  "telemetry",
  "orchestrator",
  "files",
  "environment",
  "other",
]);

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface CompactToolMatch {
  readonly name: string;
  readonly description: string;
}

export interface ToolCategorySummary {
  readonly category: string;
  readonly count: number;
  readonly sample: ReadonlyArray<string>;
}

export interface ToolSearchOutput {
  readonly tools: ReadonlyArray<ListedTool>;
  readonly moreMatches?: ReadonlyArray<CompactToolMatch>;
  readonly categories?: ReadonlyArray<ToolCategorySummary>;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly category?: string | undefined;
  readonly isEnabled?: () => boolean;
}

export interface ToolSearchOptions {
  readonly mode?: McpToolExposureMode | undefined;
  readonly category?: string | undefined;
  readonly names?: ReadonlyArray<string> | undefined;
  readonly extraTools?: ReadonlyArray<SearchableTool> | undefined;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools by BM25/category/exact names; in dynamic mode also lists them to the session. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: ToolSearchOptions,
    ) => Effect.Effect<ToolSearchOutput>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("harpia/mcp/McpToolExposure") {}

export function categorizeTool(name: string): ToolCategory {
  if (name.startsWith("linear_")) return "linear";
  if (
    name === "list_issues" ||
    name === "read_issue" ||
    name === "create_issue" ||
    name === "update_issue" ||
    name === "comment_on_issue" ||
    name === "set_issue_state" ||
    name === "link_issue" ||
    name === "link_issues" ||
    name === "unlink_issue" ||
    name === "list_thread_issues"
  ) {
    return "issues";
  }
  if (
    name.startsWith("pull_request") ||
    name.includes("_pull_request") ||
    name === "ci_logs" ||
    name === "ci_rerun"
  ) {
    return "pull_requests";
  }
  if (
    name.startsWith("harpia_attachment_") ||
    name.startsWith("attachment_") ||
    name === "harpia_thread_send_attachments"
  ) {
    return "files";
  }
  if (
    name.startsWith("harpia_thread_") ||
    name === "create_threads" ||
    name === "harpia_queue" ||
    name === "harpia_pending_request"
  ) {
    return "threads";
  }
  if (name.startsWith("harpia_project_") || name.startsWith("harpia_mcp_server")) {
    return "projects";
  }
  if (name.startsWith("harpia_worktree_")) return "worktrees";
  if (name.startsWith("preview_") || name.startsWith("harpia_preview_")) return "browser";
  if (name.startsWith("device_")) return "device";
  if (name.startsWith("studio_") || name === "html_preview" || name === "html_render") {
    return "studio";
  }
  if (name.startsWith("harpia_collab_")) return "collab";
  if (name.startsWith("email_")) return "email";
  if (name.startsWith("codegraph_")) return "codegraph";
  if (name.startsWith("harpia_vault_") || name === "request_secret") return "vault";
  if (name.startsWith("harpia_telemetry_")) return "telemetry";
  if (
    name.startsWith("delegate_") ||
    name.startsWith("task_") ||
    name.startsWith("orchestrator_") ||
    name === "schedule_task" ||
    name === "list_scheduled_tasks" ||
    name === "delete_scheduled_task" ||
    name === "run_scheduled_task_now" ||
    name === "harpia_workflow" ||
    name === "harpia_workflow_stop" ||
    name === "harpia_background_wait" ||
    name === "harpia_submit_output" ||
    name === "send_to_user"
  ) {
    return "orchestrator";
  }
  if (
    name.startsWith("harpia_environment_") ||
    name.startsWith("harpia_theme_") ||
    name.startsWith("harpia_policy_") ||
    name.startsWith("harpia_hooks_") ||
    name.startsWith("harpia_agent_workflows_") ||
    name === "harpia_feedback"
  ) {
    return "environment";
  }
  return "other";
}

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "com",
  "da",
  "das",
  "de",
  "do",
  "dos",
  "e",
  "em",
  "for",
  "from",
  "i",
  "in",
  "is",
  "it",
  "me",
  "my",
  "na",
  "no",
  "o",
  "of",
  "on",
  "or",
  "os",
  "para",
  "por",
  "that",
  "the",
  "this",
  "to",
  "um",
  "uma",
  "with",
]);

const SYNONYM_EXPANSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  remind: ["schedule_task", "list_scheduled_tasks"],
  reminder: ["schedule_task", "list_scheduled_tasks"],
  reminders: ["schedule_task", "list_scheduled_tasks"],
  cron: ["schedule_task", "list_scheduled_tasks"],
  alarm: ["schedule_task"],
  lembrete: ["schedule_task"],
  task: ["linear", "issue"],
  tasks: ["linear", "issue"],
  tarefa: ["linear", "issue"],
  tarefas: ["linear", "issue"],
  ticket: ["linear", "issue"],
  tickets: ["linear", "issue"],
  kanban: ["linear", "issue"],
  sprint: ["linear", "cycle"],
  sprints: ["linear", "cycle"],
  backlog: ["linear", "issue"],
  comentario: ["comment"],
  comentarios: ["comment"],
  projeto: ["project"],
  projetos: ["project"],
  anexo: ["attachment", "upload"],
  anexos: ["attachment", "upload"],
  anexar: ["attachment", "upload"],
  imagem: ["upload", "file"],
  imagens: ["upload", "file"],
  screenshot: ["upload", "file"],
  screenshots: ["upload", "file"],
  iniciativa: ["initiative"],
  iniciativas: ["initiative"],
  criar: ["create"],
  atualizar: ["update"],
  apagar: ["delete"],
  listar: ["list"],
  pr: ["pull_request"],
  prs: ["pull_request"],
  mr: ["pull_request"],
  ci: ["ci_logs", "ci_rerun"],
  browser: ["preview"],
  navegador: ["preview"],
  webpage: ["preview"],
  dom: ["preview"],
  phone: ["device"],
  celular: ["device"],
  mobile: ["device"],
  ios: ["device"],
  android: ["device"],
  simulator: ["device"],
  emulator: ["device"],
  secret: ["vault", "request_secret"],
  secrets: ["vault", "request_secret"],
  segredo: ["vault", "request_secret"],
  password: ["request_secret", "vault"],
  senha: ["request_secret", "vault"],
  sudo: ["request_secret", "harpia_vault_sudo"],
  token: ["vault", "request_secret"],
  erd: ["studio_db_diagram"],
  diagram: ["studio_db_diagram"],
  mockup: ["studio_ui_render"],
  chart: ["html_preview", "html_render"],
  graph: ["html_preview", "html_render", "codegraph_explore"],
  codegraph: ["codegraph_explore"],
  callgraph: ["codegraph_explore"],
  "call graph": ["codegraph_explore"],
  caller: ["codegraph_explore"],
  callers: ["codegraph_explore"],
  callee: ["codegraph_explore"],
  callees: ["codegraph_explore"],
  blast: ["codegraph_explore"],
  "blast radius": ["codegraph_explore"],
  impact: ["codegraph_explore"],
  symbol: ["codegraph_explore"],
  symbols: ["codegraph_explore"],
  reference: ["codegraph_explore"],
  references: ["codegraph_explore"],
  dependency: ["codegraph_explore"],
  dependencies: ["codegraph_explore"],
  ast: ["codegraph_explore"],
  architecture: ["codegraph_explore"],
  trace: ["codegraph_explore"],
  import: ["codegraph_explore"],
  imports: ["codegraph_explore"],
  gmail: ["email"],
  mail: ["email"],
  inbox: ["email", "email_search_messages"],
  mailbox: ["email", "email_list_mailboxes"],
  draft: ["email_create_draft"],
  rascunho: ["email_create_draft"],
  rascunhos: ["email_create_draft"],
  correio: ["email"],
  imap: ["email"],
  smtp: ["email"],
  subagent: ["delegate_task"],
  branch: ["worktree"],
  hook: ["harpia_hooks_read", "harpia_hooks_update"],
  hooks: ["harpia_hooks_read", "harpia_hooks_update"],
  lifecycle: ["harpia_hooks_read", "harpia_hooks_update"],
  pretooluse: ["harpia_hooks_read", "harpia_hooks_update"],
  posttooluse: ["harpia_hooks_read", "harpia_hooks_update"],
  workflow: ["harpia_agent_workflows_read", "harpia_agent_workflows_update"],
  workflows: ["harpia_agent_workflows_read", "harpia_agent_workflows_update"],
  atel: ["telemetry", "harpia_telemetry_export", "harpia_telemetry_overview"],
  telemetry: [
    "harpia_telemetry_overview",
    "harpia_telemetry_search_actions",
    "harpia_telemetry_cost",
  ],
  cost: ["telemetry", "harpia_telemetry_cost", "harpia_telemetry_overview"],
  costs: ["telemetry", "harpia_telemetry_cost", "harpia_telemetry_overview"],
  actions: ["telemetry", "harpia_telemetry_search_actions", "harpia_telemetry_session"],
  scopes: ["telemetry", "harpia_telemetry_scopes"],
  usage: ["telemetry", "harpia_telemetry_overview", "harpia_telemetry_cost"],
  audit: ["telemetry", "harpia_telemetry_search_actions", "harpia_telemetry_export"],
};

function foldAscii(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase();
}

function stemVariants(token: string): ReadonlyArray<string> {
  if (token.length <= 3) return [token];
  const out = new Set<string>([token]);
  if (token.endsWith("ies") && token.length > 4) {
    out.add(`${token.slice(0, -3)}y`);
  } else if (token.endsWith("ing") && token.length > 5) {
    const base = token.slice(0, -3);
    out.add(base);
    out.add(`${base}e`);
  } else if (token.endsWith("ed") && token.length > 4) {
    const base = token.slice(0, -2);
    out.add(base);
    out.add(`${base}e`);
  } else if (token.endsWith("s") && !token.endsWith("ss")) {
    const withoutS = token.slice(0, -1);
    out.add(withoutS);
    if (/(?:sh|ch|x|z|s)es$/u.test(token) && token.length > 4) {
      out.add(token.slice(0, -2));
    }
  }
  return [...out];
}

function tokenize(text: string, dropStopWords = false): string[] {
  const raw = foldAscii(text)
    .split(/[^a-z0-9]+/u)
    .filter(
      (part) => part.length > 0 && (!dropStopWords || (part.length >= 2 && !STOP_WORDS.has(part))),
    );
  const tokens: string[] = [];
  for (const part of raw) {
    for (const variant of stemVariants(part)) tokens.push(variant);
  }
  return tokens;
}

function extractSchemaPropertyNames(inputSchema: unknown): string[] {
  if (typeof inputSchema !== "object" || inputSchema === null) return [];
  const properties = (inputSchema as { readonly properties?: unknown }).properties;
  if (typeof properties !== "object" || properties === null) return [];
  return Object.keys(properties);
}

interface IndexedTool {
  readonly tool: SearchableTool;
  readonly category: string;
  readonly lowerName: string;
  readonly nameSegments: ReadonlySet<string>;
  readonly nameTokens: ReadonlySet<string>;
  readonly schemaTokens: ReadonlySet<string>;
  readonly descFreq: ReadonlyMap<string, number>;
  readonly descLen: number;
  readonly kindBias: number;
}

function toolKindBias(lowerName: string): number {
  if (
    lowerName.includes("_list") ||
    lowerName.startsWith("list_") ||
    lowerName.includes("_get") ||
    lowerName.includes("_read") ||
    lowerName.startsWith("read_") ||
    lowerName.includes("_search") ||
    lowerName.includes("_status")
  ) {
    return 0.6;
  }
  if (
    lowerName.includes("_create") ||
    lowerName.startsWith("create_") ||
    lowerName.includes("_open")
  ) {
    return 0.35;
  }
  if (
    lowerName.includes("_delete") ||
    lowerName.startsWith("delete_") ||
    lowerName.includes("_archive") ||
    lowerName.includes("_remove")
  ) {
    return -0.45;
  }
  return 0;
}

function toolCategoryOf(tool: SearchableTool): string {
  return tool.category ?? categorizeTool(tool.name);
}

function matchesCategory(tool: SearchableTool, requestedCategory: string): boolean {
  const cat = toolCategoryOf(tool).toLowerCase();
  if (cat === requestedCategory) return true;
  // Allow querying external MCP server category by either `mcp:<server>` or bare `<server>`.
  if (cat.startsWith("mcp:") && cat.slice(4) === requestedCategory) return true;
  return false;
}

function indexTools(all: ReadonlyArray<SearchableTool>): {
  readonly docs: ReadonlyArray<IndexedTool>;
  readonly avgDescLen: number;
  readonly df: ReadonlyMap<string, number>;
} {
  const df = new Map<string, number>();
  let totalDescLen = 0;
  const docs: IndexedTool[] = all.map((tool) => {
    const lowerName = tool.name.toLowerCase();
    const category = toolCategoryOf(tool);
    const nameSegments = new Set(lowerName.split("_").filter(Boolean));
    const nameTokens = new Set([...tokenize(lowerName), ...tokenize(category), lowerName]);
    const schemaTokens = new Set(
      extractSchemaPropertyNames(tool.inputSchema).flatMap((k) => tokenize(k)),
    );
    const descTokens = tokenize(tool.description, true);
    const descFreq = new Map<string, number>();
    for (const token of descTokens) {
      descFreq.set(token, (descFreq.get(token) ?? 0) + 1);
    }
    totalDescLen += descTokens.length;
    const uniqueDocTerms = new Set([...nameTokens, ...schemaTokens, ...descFreq.keys()]);
    for (const term of uniqueDocTerms) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
    return {
      tool,
      category,
      lowerName,
      nameSegments,
      nameTokens,
      schemaTokens,
      descFreq,
      descLen: descTokens.length,
      kindBias: toolKindBias(lowerName),
    };
  });
  return {
    docs,
    avgDescLen: docs.length > 0 ? Math.max(1, totalDescLen / docs.length) : 1,
    df,
  };
}

function expandQueryTerms(query: string): {
  readonly rawPhrases: ReadonlyArray<string>;
  readonly terms: ReadonlyArray<string>;
  readonly expandedTerms: ReadonlyArray<string>;
} {
  const rawPhrases = [
    ...new Set(
      query
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter((part) => part.length >= 2 && !STOP_WORDS.has(part)),
    ),
  ];
  const base = tokenize(query, true);
  const expanded = new Set<string>();
  for (const phrase of rawPhrases) {
    const syns = SYNONYM_EXPANSIONS[phrase];
    if (syns) {
      for (const syn of syns) expanded.add(syn);
    }
  }
  for (const token of base) {
    const syns = SYNONYM_EXPANSIONS[token];
    if (syns) {
      for (const syn of syns) expanded.add(syn);
    }
  }
  return {
    rawPhrases,
    terms: [...new Set(base)],
    expandedTerms: [...expanded],
  };
}

function scoreIndexed(
  doc: IndexedTool,
  parsed: ReturnType<typeof expandQueryTerms>,
  totalDocs: number,
  avgDescLen: number,
  df: ReadonlyMap<string, number>,
): number {
  const k1 = 1.2;
  // Mild length normalization so short 5-word delete descriptions do not bury rich list/get/create tools.
  const b = 0.25;
  let total = 0;

  for (const phrase of parsed.rawPhrases) {
    if (phrase === doc.lowerName) total += 120;
    else if (doc.lowerName.startsWith(`${phrase}_`)) total += 22;
    else if (doc.nameSegments.has(phrase)) total += 12;
    else if (phrase.includes("_") && doc.lowerName.includes(phrase)) total += 10;
    if (phrase === doc.category) total += 18;
  }

  const scoreTerm = (term: string, weight: number) => {
    const docFreq = df.get(term) ?? 0;
    const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
    if (doc.nameTokens.has(term)) total += weight * 3.8 * (1 + idf);
    if (doc.schemaTokens.has(term)) total += weight * 1.6 * (1 + idf);
    const tf = doc.descFreq.get(term) ?? 0;
    if (tf > 0) {
      const bm25 = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.descLen) / avgDescLen));
      total += weight * bm25 * (1 + idf);
    }
  };

  for (const term of parsed.terms) scoreTerm(term, 1.0);
  for (const term of parsed.expandedTerms) {
    if (term === doc.lowerName) total += 35;
    else if (term.includes("_")) {
      if (doc.lowerName.includes(term)) total += 12;
    } else scoreTerm(term, 0.55);
  }
  if (total <= 0) return 0;
  return Math.max(0.001, total + doc.kindBias);
}

function buildCategorySummaries(
  enabled: ReadonlyArray<SearchableTool>,
): ReadonlyArray<ToolCategorySummary> {
  const buckets = new Map<string, string[]>();
  for (const tool of enabled) {
    const cat = toolCategoryOf(tool);
    const list = buckets.get(cat) ?? [];
    list.push(tool.name);
    buckets.set(cat, list);
  }
  return [...buckets.entries()]
    .map(([category, names]) => ({
      category,
      count: names.length,
      sample: names.slice(0, 5),
    }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
}

function safeTruncate(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars
    ? text
    : `${chars.slice(0, Math.max(0, maxChars - 3)).join("")}...`;
}

function shortDescription(description: string): string {
  // Split at sentence end while ignoring common abbreviations like "e.g." or "i.e.".
  const match = /^(.+?)(?<!\b(?:e\.g|i\.e|vs|etc))([.!?])(?:\s+|$)/u.exec(description);
  const firstSentence = match ? `${match[1]}${match[2]}` : description;
  return safeTruncate(firstSentence, 120);
}

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

function buildProxyPayload(
  tools: ReadonlyArray<ListedTool>,
  moreMatches: ReadonlyArray<CompactToolMatch>,
): ToolSearchOutput {
  return moreMatches.length > 0 ? { tools, moreMatches } : { tools };
}

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>): boolean => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    let addedNew = false;
    for (const name of names) {
      if (!DIRECT_TOOLS.has(name) && !listed.has(name)) addedNew = true;
      listed.add(name);
    }
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
    return addedNew;
  };

  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const baseTools = tools();
      const allTools =
        options?.extraTools && options.extraTools.length > 0
          ? [...baseTools, ...options.extraTools]
          : baseTools;
      const enabled = allTools.filter(
        (tool) =>
          tool.name !== TOOL_SEARCH &&
          tool.name !== TOOL_CALL &&
          (tool.isEnabled === undefined || tool.isEnabled()),
      );

      const trimmedQuery = query.trim();
      const lowerQuery = trimmedQuery.toLowerCase();
      const isWildcardQuery =
        trimmedQuery.length === 0 ||
        lowerQuery === "catalog" ||
        lowerQuery === "categories" ||
        lowerQuery === "*";
      const requestedCategory = options?.category?.trim().toLowerCase();
      const requestedNames = options?.names
        ? [...new Set(options.names.map((name) => name.trim().toLowerCase()).filter(Boolean))]
        : undefined;

      // Mode 1: Exact-name schema inspection (Apify `fetch-actor-details` / Speakeasy `describe_tools`)
      let ranked: ReadonlyArray<SearchableTool>;
      if (requestedNames && requestedNames.length > 0) {
        const byLower = new Map(enabled.map((tool) => [tool.name.toLowerCase(), tool] as const));
        ranked = requestedNames.flatMap((name) => {
          const match = byLower.get(name);
          return match === undefined ? [] : [match];
        });
      } else if (!requestedCategory && isWildcardQuery) {
        // Mode 2: Live category catalog (only currently enabled tool categories)
        return {
          tools: [],
          categories: buildCategorySummaries(enabled),
        };
      } else {
        // Mode 3: BM25 + category + synonym search
        const pool = requestedCategory
          ? enabled.filter((tool) => matchesCategory(tool, requestedCategory))
          : enabled;
        if (isWildcardQuery && requestedCategory) {
          ranked = [...pool].sort(
            (a, b) =>
              toolKindBias(b.name.toLowerCase()) - toolKindBias(a.name.toLowerCase()) ||
              a.name.localeCompare(b.name),
          );
        } else {
          const indexed = indexTools(pool);
          const parsed = expandQueryTerms(trimmedQuery);
          ranked = indexed.docs
            .map((doc) => ({
              tool: doc.tool,
              score: scoreIndexed(doc, parsed, indexed.docs.length, indexed.avgDescLen, indexed.df),
            }))
            .filter((match) => match.score > 0)
            .sort((a, b) => b.score - a.score)
            .map((match) => match.tool);
        }
      }

      if (ranked.length === 0) {
        return {
          tools: [],
          categories: buildCategorySummaries(enabled),
        };
      }

      const detailedCap =
        requestedNames && requestedNames.length > 0
          ? ranked.length
          : Math.min(ranked.length, MAX_DETAILED_RESULTS);

      if (options?.mode === "deferred-proxy") {
        const detailedCandidates = ranked.slice(0, detailedCap);
        const overflowCandidates = ranked.slice(detailedCap, detailedCap + MAX_MORE_MATCHES);
        const potentialSpillCount =
          overflowCandidates.length + Math.max(0, detailedCandidates.length - 1);
        const reserveBytes = Math.min(MORE_MATCHES_RESERVE_BYTES, potentialSpillCount * 160);
        const schemaBudget = MAX_PROXY_SCHEMA_BYTES - reserveBytes;

        const results: Array<ListedTool> = [];
        const moreMatches: Array<CompactToolMatch> = [];

        for (const tool of detailedCandidates) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes(buildProxyPayload([...results, withSchema], moreMatches)) <= schemaBudget) {
            results.push(withSchema);
            continue;
          }
          // Only fall back to schema-less inside `tools` when this single tool's schema exceeds
          // the budget on its own; otherwise keep `tools` schema-complete and spill to `moreMatches`.
          const individuallyOversized =
            utf8Bytes(buildProxyPayload([withSchema], [])) > schemaBudget;
          if (individuallyOversized || results.length === 0) {
            const compact: ListedTool = { name: tool.name, description: tool.description };
            if (utf8Bytes(buildProxyPayload([...results, compact], moreMatches)) <= schemaBudget) {
              results.push(compact);
              continue;
            }
            if (results.length === 0) {
              results.push({
                name: tool.name,
                description: `${safeTruncate(tool.description, 200)} (Truncated: exceeds response budget.)`,
              });
              continue;
            }
          }
          const spill: CompactToolMatch = {
            name: tool.name,
            description: shortDescription(tool.description),
          };
          if (
            utf8Bytes(buildProxyPayload(results, [...moreMatches, spill])) <= MAX_PROXY_SCHEMA_BYTES
          ) {
            moreMatches.push(spill);
          }
        }

        // Pack remaining matches as compact 1-line index strictly within MAX_PROXY_SCHEMA_BYTES.
        for (const tool of overflowCandidates) {
          const entry: CompactToolMatch = {
            name: tool.name,
            description: shortDescription(tool.description),
          };
          if (
            utf8Bytes(buildProxyPayload(results, [...moreMatches, entry])) <= MAX_PROXY_SCHEMA_BYTES
          ) {
            moreMatches.push(entry);
          } else {
            break;
          }
        }

        return buildProxyPayload(results, moreMatches);
      }

      const toLoad = ranked.slice(0, detailedCap);
      const overflow = ranked.slice(detailedCap, detailedCap + MAX_MORE_MATCHES);
      if (toLoad.length > 0) {
        const changed = load(
          providerSessionId,
          toLoad.map((tool) => tool.name),
        );
        if (changed) yield* announceListChanged();
      }
      return overflow.length > 0
        ? {
            tools: toLoad.map(({ name, description }) => ({ name, description })),
            moreMatches: overflow.map(({ name, description }) => ({
              name,
              description: shortDescription(description),
            })),
          }
        : { tools: toLoad.map(({ name, description }) => ({ name, description })) };
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
