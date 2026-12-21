import type { BuiltinGuardConfig } from "@harpia/contracts";

const HARPIA_GUARD_RUNNER_MARKER = "// HARPIA-GUARD-RUNNER-V1";
const HARPIA_ENV_KEYS_MARKER = "// HARPIA-ENV-KEYS-V1";
export const HARPIA_GUARD_RUNNER_FILENAME = "harpia-guard-runner.mjs";
export const HARPIA_ENV_KEYS_FILENAME = "env-keys.mjs";
export const HARPIA_GUARD_CONFIG_FILENAME = "guardrails.json";
export const HARPIA_ANTIGRAVITY_GUARD_GROUP = "harpia-guardrails";

export const DEFAULT_BUILTIN_GUARD_CONFIG: BuiltinGuardConfig = {
  secretShield: true,
  mainCheckout: true,
  testTamper: true,
  stopGate: false,
};

export const HARPIA_ENV_KEYS_SOURCE = `#!/usr/bin/env node
${HARPIA_ENV_KEYS_MARKER}
// Safe .env key inspector shipped by Harpia: prints key names and filled/empty status, never values.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const SAFE_NAME = /^[A-Z][A-Z0-9_]*$/;
const ASSIGN = /^\\s*(?:export\\s+)?([^=\\s#][^=\\s]*)\\s*=(.*)$/;
const EXAMPLE_NAMES = [".env.example", "env.example", ".env.sample", ".env.template", "example.env"];

function closes(s, q) {
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "\\\\") i += 1;
    else if (s[i] === q) return true;
  }
  return false;
}

function isFilled(raw) {
  let v = raw.trim();
  if (/^["'\`]/.test(v)) {
    const end = v.lastIndexOf(v[0]);
    v = v.slice(1, end > 0 ? end : undefined);
  } else {
    v = v.replace(/\\s+#.*$/, "");
  }
  v = v.trim();
  return v !== "" && !/^(?:todo|changeme|change-me|xxx+|<[^>]*>)$/i.test(v) && !/^TODO\\b/i.test(v);
}

export function inspectDotenv(text) {
  const keys = new Map();
  let hidden = 0;
  let malformed = 0;
  let duplicates = 0;
  const lines = String(text).split(/\\r?\\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const m = line.match(ASSIGN);
    if (!m) {
      malformed += 1;
      continue;
    }
    let value = m[2].trim();
    const q = value[0];
    if ((q === '"' || q === "'" || q === "\`") && !closes(value.slice(1), q)) {
      while (i + 1 < lines.length) {
        i += 1;
        value += "\\n" + lines[i];
        if (closes(lines[i], q)) break;
      }
    }
    const filled = isFilled(value);
    if (!SAFE_NAME.test(m[1])) {
      hidden += 1;
      continue;
    }
    if (keys.has(m[1])) duplicates += 1;
    keys.set(m[1], filled);
  }
  return { keys, hidden, malformed, duplicates };
}

export function report(file, exampleFile) {
  const own = inspectDotenv(readFileSync(file, "utf8"));
  const out = {
    file,
    keys: own.keys.size,
    filled: [...own.keys.values()].filter(Boolean).length,
    empty: [...own.keys].filter(([, f]) => !f).map(([k]) => k),
    hiddenNames: own.hidden,
    malformedLines: own.malformed,
    duplicateKeys: own.duplicates,
    example: null,
    missingFromFile: [],
    notInExample: [],
  };
  if (exampleFile && existsSync(exampleFile)) {
    const ex = inspectDotenv(readFileSync(exampleFile, "utf8"));
    out.example = exampleFile;
    out.missingFromFile = [...ex.keys.keys()].filter((k) => !own.keys.has(k));
    out.notInExample = [...own.keys.keys()].filter((k) => !ex.keys.has(k));
  }
  return out;
}

export function findExample(file) {
  const dir = dirname(file);
  const base = basename(file);
  const candidates = [\`\${base}.example\`, ...EXAMPLE_NAMES];
  return candidates.map((n) => join(dir, n)).find((p) => p !== file && existsSync(p)) ?? null;
}

function format(r) {
  const lines = [\`\${r.file}: \${r.keys} keys, \${r.filled} filled, \${r.empty.length} empty or placeholder\`];
  if (r.empty.length) lines.push(\`  empty: \${r.empty.join(" ")}\`);
  if (r.malformedLines) lines.push(\`  malformed lines (not shown): \${r.malformedLines}\`);
  if (r.hiddenNames) lines.push(\`  non-standard names (not shown, may be value fragments): \${r.hiddenNames}\`);
  if (r.duplicateKeys) lines.push(\`  duplicate keys: \${r.duplicateKeys}\`);
  if (r.example) {
    lines.push(\`  compared with \${r.example}:\`);
    lines.push(\`    in the example but missing here: \${r.missingFromFile.join(" ") || "-"}\`);
    lines.push(\`    here but not in the example: \${r.notInExample.join(" ") || "-"}\`);
  }
  return lines.join("\\n");
}

function main(argv) {
  let json = false;
  let example = null;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--example") example = argv[++i];
    else if (a === "-h" || a === "--help") {
      process.stdout.write("usage: env-keys.mjs [--json] [--example <file>] [file ...]  (default ./.env)\\nPrints key names and filled/empty only, never values.\\n");
      return 0;
    } else files.push(a);
  }
  if (!files.length) files.push(".env");
  const results = [];
  for (const f of files) {
    if (!existsSync(f)) {
      process.stderr.write(\`\${f}: not found\\n\`);
      continue;
    }
    results.push(report(f, example ?? findExample(f)));
  }
  process.stdout.write(json ? \`\${JSON.stringify(results, null, 2)}\\n\` : \`\${results.map(format).join("\\n\\n")}\\n\`);
  return results.length === files.length ? 0 : 1;
}

if (process.argv[1] && basename(process.argv[1]) === "${HARPIA_ENV_KEYS_FILENAME}") {
  process.exitCode = main(process.argv.slice(2));
}
`;

export const HARPIA_GUARD_RUNNER_SOURCE = `#!/usr/bin/env node
${HARPIA_GUARD_RUNNER_MARKER}
// Managed by Harpia: cross-harness deterministic PreToolUse & Stop guardrails runner.
// Enforces: secretShield, mainCheckout (+ unmanaged git worktree add), testTamper, and stopGate.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = join(HERE, "${HARPIA_GUARD_CONFIG_FILENAME}");
const DEFAULT_ENV_KEYS_PATH = join(HERE, "${HARPIA_ENV_KEYS_FILENAME}");

const DEFAULT_GUARDS = Object.freeze({
  secretShield: true,
  mainCheckout: true,
  testTamper: true,
  stopGate: false,
});

const SHELL_TOOLS = new Set([
  "bash",
  "powershell",
  "run_command",
  "shell",
  "execute_command",
  "terminal",
]);

const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

// --- Secret Shield (.env, SSH private keys, certificates, vault storage) ---
const EXAMPLE_PART = /(?:^|[._-])(?:example|sample|template|dist|defaults?|schema)(?:$|[._-])/i;
const LITERAL_ENV = /(?:^|[^\\w.-])(\\.env(?:rc)?(?:\\.[\\w.-]+)?)(?=$|[^\\w.-])/gi;
const DOT_GLOB = /(?:^|[^\\w.-])(\\.[\\w.*?[\\]{},-]*[*?[{][\\w.*?[\\]{},-]*)/g;
const ENV_CANDIDATES = [".env", ".env.local", ".env.production", ".envrc"];
const PATH_KEY = /(?:^|_)(?:file_?path|absolute_?path|directory_?path|search_?path|relative_?path|notebook_?path|target_?file|path|paths|file|source|destination|target|uri|glob|filename)$/i;
const PROTECTED_CRED_RE = /(?:^|\\/)(?:\\.aws\\/credentials|\\.npmrc|\\.netrc|\\.pypirc|secrets\\/vault-[^/]+\\.bin(?:\\.[^/]+\\.tmp)?)$/i;
const PROTECTED_KEY_EXT_RE = /\\.(?:pem|key|p12|pfx)$/i;
const SSH_PRIVATE_BASENAME_RE = /^id_(?:rsa|ed25519|ecdsa|dsa)$/i;

const WRAPPERS = new Set([
  "sudo", "doas", "command", "exec", "nohup", "time", "nice", "ionice", "stdbuf", "timeout", "xargs", "builtin", "env", "setsid",
]);
const SHELL_EVAL_PROGRAMS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "ash", "cmd", "eval", "pwsh", "powershell",
]);
const PRINTERS = new Set([
  "cat", "tac", "less", "more", "most", "head", "tail", "bat", "batcat", "nl", "od", "hexdump", "xxd",
  "strings", "cut", "sort", "uniq", "column", "fold", "fmt", "paste", "pr", "rev", "base64", "base32",
  "iconv", "jq", "yq", "diff", "sdiff", "colordiff", "comm", "join", "view", "vi", "vim", "nvim",
  "nano", "emacs", "ed", "zcat", "tee", "awk", "gawk", "mawk", "envsubst", "get-content", "gc", "type",
]);
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "git"]);
const QUIET_SEARCH_GREP = /^-(?:[a-zA-Z]*[qclL][a-zA-Z]*)$|^--(?:quiet|silent|count|files-with-matches|files-without-match)$/;
const QUIET_SEARCH_RG = /^-(?:[a-zA-Z]*[qcl][a-zA-Z]*)$|^--(?:quiet|count|count-matches|files-with-matches|files-without-match)$/;
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source",
]);
const COPIERS = new Set(["cp", "mv", "install", "rsync", "scp", "ln", "dd"]);
const SENDERS = new Set(["curl", "wget", "nc", "ncat", "netcat", "http", "https", "xh", "ssh", "mail", "sendmail"]);
const INTERPRETERS = /^(?:node|nodejs|deno|bun|python[0-9.]*|ruby|perl|php|pwsh|powershell)$/;
const PRINT_CALL = /\\b(?:console\\.(?:log|info|warn|error|dir|table)|print|println|printf|puts|p|pp|echo|say|write|writeLine|Write-Host|Write-Output|stdout|stderr)\\b/;
const VAR_PRINT = /(?:^|[\\s;&|(\`])(?:(?:echo|printf|print)\\b[^;&|\\n]*\\$|printenv\\b|env\\s*(?:$|[;&|)\\n])|set\\s*(?:$|[;&|)\\n])|export\\s+-p\\b|declare\\s+-[a-zA-Z]*[px]|typeset\\s+-[a-zA-Z]*[px]|compgen\\s+-[ev]|Get-ChildItem\\s+env:|gci\\s+env:|dir\\s+env:)/i;
const LOADS_ENV = /(?:^|[\\s;&|(\`])(?:source|\\.)\\s+["']?[^\\s;&|"']*\\.env(?:rc)?\\b|<\\s*["']?[^\\s;&|"']*\\.env\\b|(?:set\\s+-a|set\\s+-o\\s+allexport)\\b/i;

// --- Worktree / Main Checkout Guard ---
const PROTECTED_REFS = new Set(["ref: refs/heads/main", "ref: refs/heads/master"]);
const CLAUSE_NEGATION_RE =
  /(?:^|[^\\p{L}\\p{N}_])(?:don['’]?t|do\\s+not|does\\s+not|doesn['’]?t|did\\s+not|didn['’]?t|never|not|cannot|can['’]?t|shouldn['’]?t|should\\s+not|mustn['’]?t|must\\s+not|won['’]?t|avoid|stop|without|refuse|forbid|prohibit|disallow|n[aã]o|nunca|jamais|sem|evit[ae]r?)(?=$|[^\\p{L}\\p{N}_])/iu;
const TRAILING_NEGATION_RE =
  /(?:^|[^\\p{L}\\p{N}_])(?:is\\s+not\\s+allowed|not\\s+allowed|forbidden|prohibited|disallowed|n[aã]o\\s+(?:pode|[eé]\\s+permitido))(?=$|[^\\p{L}\\p{N}_])/iu;
const MAIN_EDIT_GRANT_RE =
  /\\b(?:(?:edit(?:ing|ar|e)?|write|writing|modify(?:ing)?|change|work(?:ing|ar)?|trabalh(?:ar|e)|commit(?:ting|ar)?|apply|aplic(?:ar|a)|faz(?:er)?|fa[cç]a|alter(?:ar|e)|mud(?:ar|e)|allow(?:ing)?|permit(?:a|ir|o)?)\\s+(?:files?\\s+)?(?:directly\\s+|direto\\s+)?(?:on|in|to|na|no)\\s+(?:the\\s+|o\\s+)?(?:main(?:\\s+checkout|\\s+branch)?|master(?:\\s+checkout|\\s+branch)?|primary\\s+checkout|checkout\\s+principal)|(?:allow|permit(?:a|ir|o)?)\\s+(?:direct\\s+)?(?:main|master)\\s+(?:edits?|checkout\\s+edits?))\\b/i;

// --- Test Tamper Guard ---
const TEST_FILE_RE = /(?:^|[\\\\/])(?:__tests__[\\\\/]|.*\\.(?:test|spec)\\.[cm]?[jt]sx?$|test_[^\\\\/]+\\.py$|.*_test\\.(?:py|go)$)/i;
const TAMPER_PATTERNS = [
  { re: /(?:^|[;\\n])[ \\t]*(?:test|it|describe)\\.(?:skip|only|todo)\\s*\\(/m, label: "test/it/describe .skip/.only/.todo" },
  { re: /(?:^|[;\\n])[ \\t]*(?:xit|xdescribe|xtest)\\s*\\(/m, label: "xit/xdescribe/xtest" },
  { re: /(?:^|\\n)\\s*\\/\\/\\s*@ts-nocheck\\b/m, label: "@ts-nocheck" },
  { re: /(?:^|\\n)\\s*\\/\\*\\s*eslint-disable\\b|(?:^|\\n)\\s*\\/\\/\\s*eslint-disable(?:-next-line)?\\b/m, label: "eslint-disable" },
];
const TEST_TAMPER_GRANT_RE =
  /\\b(?:(?:skip|disable|comment\\s+out|allow\\s+skipping|allow\\s+disabling)\\s+(?:(?:this|that|the|these)\\s+)?tests?|allow\\s+(?:test|it|describe)\\.(?:skip|only|todo)|(?:pul(?:e|a|ar)|desabilit(?:e|a|ar))\\s+(?:(?:o|os|esse|este)\\s+)?testes?|permit(?:o|a|ir)\\s+(?:test\\.)?skip)\\b/i;

// --- Stop Gate ---
const STOP_GATE_HEAD_FILE = "harpia-stop-gate-head";
const STOP_GATE_TAIL_LINES = 60;
const STOP_GATE_DEFAULT_TIMEOUT_S = 240;
const STOP_GATE_MAX_TIMEOUT_S = 290;

function toPosix(p) {
  return String(p ?? "").replaceAll("\\\\", "/");
}

function loadGuardConfig(env = process.env) {
  const cfgPath = env.HARPIA_GUARDRAILS_CONFIG || DEFAULT_CONFIG_PATH;
  if (!existsSync(cfgPath)) {
    return { ok: true, guards: { ...DEFAULT_GUARDS }, envKeysPath: DEFAULT_ENV_KEYS_PATH };
  }
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    const g = raw && typeof raw === "object" && raw.guards && typeof raw.guards === "object" ? raw.guards : {};
    return {
      ok: true,
      guards: {
        secretShield: g.secretShield !== false,
        mainCheckout: g.mainCheckout !== false,
        testTamper: g.testTamper !== false,
        stopGate: g.stopGate === true,
      },
      envKeysPath: typeof raw?.envKeysPath === "string" && raw.envKeysPath ? raw.envKeysPath : DEFAULT_ENV_KEYS_PATH,
    };
  } catch (err) {
    return {
      ok: false,
      error: \`Harpia guardrails config (\${cfgPath}) is invalid JSON (\${err?.message || err}). Fix it or reinstall via Harpia Settings -> Hooks.\`,
    };
  }
}

function extractToolInfo(input) {
  const toolName = String(input?.toolCall?.name || input?.tool_name || "");
  const toolInput = (input?.toolCall?.args && typeof input.toolCall.args === "object")
    ? input.toolCall.args
    : (input?.tool_input && typeof input.tool_input === "object" ? input.tool_input : {});
  const userText = String(input?.lastUserInput || input?.prompt || "");
  const cwd = (typeof input?.cwd === "string" && input.cwd) ||
    (Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0]) ||
    process.cwd();
  return { toolName, toolLower: toolName.toLowerCase(), toolInput, userText, cwd };
}

function isEnvName(name) {
  const b = String(name).toLowerCase();
  if (b === ".envrc") return true;
  if (!/^\\.env(?:$|\\.)/.test(b)) return false;
  return !EXAMPLE_PART.test(b.slice(4));
}

function globToRegex(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) out += "\\\\[";
      else {
        out += \`[\${glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\\\/g, "\\\\\\\\")}]\`;
        i = end;
      }
    } else if (c === "{") {
      const end = glob.indexOf("}", i + 1);
      if (end < 0) out += "\\\\{";
      else {
        out += \`(?:\${glob.slice(i + 1, end).split(",").map((p) => p.replace(/[.+^$()|\\\\]/g, "\\\\$&").replace(/\\*/g, "[^/]*")).join("|")})\`;
        i = end;
      }
    } else out += c.replace(/[.+^$()|\\\\]/g, "\\\\$&");
  }
  try {
    return new RegExp(\`^\${out}$\`, "i");
  } catch {
    return null;
  }
}

function mentionsEnvFile(text) {
  for (const m of String(text ?? "").matchAll(LITERAL_ENV)) {
    if (isEnvName(m[1])) return true;
  }
  return false;
}

function globHitsEnvFile(code) {
  for (const m of String(code ?? "").matchAll(DOT_GLOB)) {
    const base = m[1].split("/").pop();
    const re = globToRegex(base);
    if (re && ENV_CANDIDATES.some((c) => re.test(c))) return true;
  }
  return false;
}

function isProtectedSecretPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const normalized = toPosix(rawPath).replace(/\\/+$/, "");
  const base = normalized.split("/").pop() || "";
  if (isEnvName(base)) return ".env";
  if (/[*?[{]/.test(rawPath)) {
    const re = globToRegex(base);
    if (re && ENV_CANDIDATES.some((c) => re.test(c))) return ".env";
  }
  const lower = normalized.toLowerCase();
  const lowerBase = base.toLowerCase();
  if (
    /(?:^|\\/)\\.ssh\\//.test(lower) &&
    !lowerBase.endsWith(".pub") &&
    lowerBase !== "known_hosts" &&
    lowerBase !== "config" &&
    lowerBase !== "authorized_keys"
  ) {
    return "~/.ssh/*";
  }
  if (SSH_PRIVATE_BASENAME_RE.test(lowerBase)) return lowerBase;
  if (PROTECTED_CRED_RE.test(normalized)) return base;
  if (PROTECTED_KEY_EXT_RE.test(lowerBase)) return base;
  return null;
}

function collectPathValues(obj, out = [], depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 3) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (PATH_KEY.test(k)) {
      if (typeof v === "string") out.push(v);
      else if (Array.isArray(v)) out.push(...v.filter((x) => typeof x === "string"));
    } else if (v && typeof v === "object") {
      collectPathValues(v, out, depth + 1);
    }
  }
  return out;
}

function isSanctionedInspector(segment, envKeysPath, home = homedir()) {
  const s = segment.trim();
  if (/\\$\\(|\`|<\\(/.test(s)) return false;
  const normSeg = toPosix(s);
  const esc = (p) => toPosix(p).replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
  const candidates = [
    envKeysPath,
    join(home, ".harpia", "hooks", "${HARPIA_ENV_KEYS_FILENAME}"),
    join(home, ".claude", "trust-pyramid", "env-keys.mjs"),
  ];
  for (const c of candidates) {
    const re = new RegExp(\`^node\\\\s+(["']?)\${esc(c)}\\\\1(?=\\\\s|$)\`, "i");
    if (re.test(normSeg)) return true;
  }
  const homeRel = /^node\\s+(["']?)(?:~|\\$HOME|\\$\\{HOME\\})\\/(?:\\.harpia\\/hooks|\\.claude\\/trust-pyramid)\\/env-keys\\.mjs\\1(?=\\s|$)/i;
  return homeRel.test(normSeg);
}

function extractShellCommand(toolInput) {
  const cmd =
    toolInput.command ??
    toolInput.CommandLine ??
    toolInput.command_line ??
    toolInput.commandLine;
  return typeof cmd === "string" && cmd.trim() ? cmd : null;
}

function extractWritePath(toolInput) {
  const candidate =
    toolInput.file_path ??
    toolInput.filePath ??
    toolInput.path ??
    toolInput.Path ??
    toolInput.TargetFile ??
    toolInput.target_file ??
    toolInput.AbsolutePath ??
    toolInput.absolute_path ??
    toolInput.notebook_path;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function hasAffirmativeGrant(userText, grantRe) {
  if (typeof userText !== "string" || !userText.trim()) return false;
  for (const clause of userText.split(/[.!?\\n;,]+/)) {
    const match = grantRe.exec(clause);
    if (!match) continue;
    const prefix = clause.slice(0, match.index);
    const suffix = clause.slice(match.index + match[0].length);
    if (
      CLAUSE_NEGATION_RE.test(prefix) ||
      /(?:^|[^\\p{L}\\p{N}_])no\\s*$/iu.test(prefix) ||
      TRAILING_NEGATION_RE.test(suffix)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function splitShellSegments(text) {
  const input = String(text ?? "");
  const out = [];
  const subStack = [];
  let cur = "";
  let quote = "";
  const flush = () => {
    if (cur) {
      out.push(cur);
      cur = "";
    }
  };
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    const next = input[i + 1] ?? "";
    if (quote === "'") {
      cur += c;
      if (c === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      if (c === "\\\\" && (next === '"' || next === "\\\\" || next === "$" || next === "\`")) {
        cur += c + next;
        i += 1;
        continue;
      }
      if (c === "$" && next === "(") {
        flush();
        subStack.push({ kind: "$(", outerQuote: '"', parenDepth: 0 });
        quote = "";
        i += 1;
        continue;
      }
      if (c === "\`") {
        flush();
        subStack.push({ kind: "\`", outerQuote: '"' });
        quote = "";
        continue;
      }
      cur += c;
      if (c === '"') quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    const top = subStack[subStack.length - 1];
    if (c === "$" && next === "(") {
      flush();
      subStack.push({ kind: "$(", outerQuote: "", parenDepth: 0 });
      i += 1;
      continue;
    }
    if (c === "\`") {
      flush();
      if (top && top.kind === "\`") {
        subStack.pop();
        quote = top.outerQuote;
      } else {
        subStack.push({ kind: "\`", outerQuote: "" });
      }
      continue;
    }
    if (c === "(" && top && top.kind === "$(") {
      top.parenDepth += 1;
      cur += c;
      continue;
    }
    if (c === ")" && top && top.kind === "$(") {
      if (top.parenDepth > 0) {
        top.parenDepth -= 1;
        cur += c;
      } else {
        flush();
        subStack.pop();
        quote = top.outerQuote;
      }
      continue;
    }
    if ((c === "|" && next === "|") || (c === "&" && next === "&")) {
      flush();
      i += 1;
      continue;
    }
    if (c === ";" || c === "|" || c === "\\n" || c === "&") {
      flush();
      continue;
    }
    cur += c;
  }
  flush();
  return out;
}

function tokenizeShellSegment(seg) {
  const input = seg.trim().replace(/^[({\\s]+/, "");
  const tokens = [];
  let raw = "";
  let posix = "";
  let inToken = false;
  let quote = "";
  const flush = () => {
    if (inToken) {
      tokens.push({ raw, posix, isRedir: false });
      raw = "";
      posix = "";
      inToken = false;
    }
  };
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    const next = input[i + 1] ?? "";
    if (quote === "'") {
      if (c === "'") quote = "";
      else {
        raw += c;
        posix += c;
      }
      continue;
    }
    if (quote === '"') {
      if (c === "\\\\" && (next === '"' || next === "\\\\" || next === "$" || next === "\`")) {
        raw += next;
        posix += next;
        i += 1;
      } else if (c === '"') {
        quote = "";
      } else {
        raw += c;
        posix += c;
      }
      continue;
    }
    if (c === "\\\\" && next !== "" && !/\\s/.test(next)) {
      raw += c + next;
      posix += next;
      inToken = true;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
      continue;
    }
    if (/\\s/.test(c)) {
      flush();
      continue;
    }
    if (c === "<" || c === ">") {
      if (inToken && /^\\d+$/.test(raw)) {
        let op = raw + c;
        raw = "";
        posix = "";
        inToken = false;
        if (next === c || next === "&" || (c === "<" && next === ">")) {
          op += next;
          i += 1;
          if (op.endsWith("<<") && input[i + 1] === "<") {
            op += "<";
            i += 1;
          } else if (op.endsWith("&")) {
            while (i + 1 < input.length && /[0-9-]/.test(input[i + 1])) {
              op += input[++i];
            }
          }
        }
        tokens.push({ raw: op, posix: op, isRedir: true });
      } else {
        flush();
        let op = c;
        if (next === c || next === "&" || (c === "<" && next === ">")) {
          op += next;
          i += 1;
          if (op === "<<" && input[i + 1] === "<") {
            op += "<";
            i += 1;
          } else if (op.endsWith("&")) {
            while (i + 1 < input.length && /[0-9-]/.test(input[i + 1])) {
              op += input[++i];
            }
          }
        }
        tokens.push({ raw: op, posix: op, isRedir: true });
      }
      continue;
    }
    raw += c;
    posix += c;
    inToken = true;
  }
  flush();
  return tokens;
}

const REDIR_OP_RE = /^\\d*(?:<<<|<<|>>|<>|<&[0-9-]*|>&[0-9-]*|<|>)$/;
const STANDALONE_REDIR_RE = /^\\d*(?:<<<|<<|>>|<>|<|>|>&)$/;
const INPUT_REDIR_RE = /^\\d*<(?!<)/;
const WINDOWS_PATH_RE = /^(?:[A-Za-z]:\\\\|\\\\\\\\|\\.\\.?\\\\)/;

function isWindowsToken(tok) {
  return WINDOWS_PATH_RE.test(tok.raw) || /\\.(?:exe|cmd|bat)$/i.test(tok.raw);
}

function resolveTokenValue(tok) {
  if (!tok) return "";
  if (typeof tok === "string") return tok;
  return isWindowsToken(tok) ? tok.raw : tok.posix;
}

function isProtectedSecretToken(tok) {
  if (!tok) return null;
  if (typeof tok === "string") return isProtectedSecretPath(tok);
  return isProtectedSecretPath(tok.posix) ?? isProtectedSecretPath(tok.raw);
}

function normalizeProgramName(tok) {
  if (!tok) return "";
  if (typeof tok === "string") {
    const base = tok.replace(/^["']|["']$/g, "").replaceAll("\\\\", "/").split("/").pop() || "";
    return base.toLowerCase().replace(/\\.(?:exe|cmd|bat)$/i, "");
  }
  const src = isWindowsToken(tok) ? tok.raw.replaceAll("\\\\", "/") : tok.posix;
  const base = src.replace(/^["']|["']$/g, "").split("/").pop() || "";
  return base.toLowerCase().replace(/\\.(?:exe|cmd|bat)$/i, "");
}

function skipWrapperArgs(wrapper, tokens, idx) {
  let i = idx;
  if (wrapper === "env") {
    while (i < tokens.length) {
      if (tokens[i].isRedir) break;
      const t = resolveTokenValue(tokens[i]);
      if (t === "--") { i += 1; break; }
      if (/^-(?:u|C|S)$/.test(t) || /^--(?:unset|chdir|split-string)$/.test(t)) { i += 2; continue; }
      if (t.startsWith("-") || /^[A-Za-z_]\\w*=/.test(t)) { i += 1; continue; }
      break;
    }
    return i;
  }
  if (wrapper === "timeout") {
    while (i < tokens.length) {
      if (tokens[i].isRedir) break;
      const t = resolveTokenValue(tokens[i]);
      if (t === "--") { i += 1; break; }
      if (/^-(?:k|s)$/.test(t) || /^--(?:kill-after|signal)$/.test(t)) { i += 2; continue; }
      if (t.startsWith("-")) { i += 1; continue; }
      break;
    }
    if (i < tokens.length && !tokens[i].isRedir && /^\\d+(?:\\.\\d+)?[smhd]?$/i.test(resolveTokenValue(tokens[i]))) i += 1;
    return i;
  }
  if (wrapper === "nice") {
    while (i < tokens.length) {
      if (tokens[i].isRedir) break;
      const t = resolveTokenValue(tokens[i]);
      if (t === "--") { i += 1; break; }
      if (t === "-n" || t === "--adjustment") { i += 2; continue; }
      if (t.startsWith("-")) { i += 1; continue; }
      break;
    }
    return i;
  }
  if (wrapper === "sudo" || wrapper === "doas") {
    while (i < tokens.length) {
      if (tokens[i].isRedir) break;
      const t = resolveTokenValue(tokens[i]);
      if (t === "--") { i += 1; break; }
      if (/^-(?:u|g|C|D|h|p|r|t|T|U)$/.test(t) || /^--(?:user|group|chdir|host|prompt|role|type|other-user)$/.test(t)) { i += 2; continue; }
      if (t.startsWith("-") || /^[A-Za-z_]\\w*=/.test(t)) { i += 1; continue; }
      break;
    }
    return i;
  }
  if (wrapper === "stdbuf") {
    while (i < tokens.length) {
      if (tokens[i].isRedir) break;
      const t = resolveTokenValue(tokens[i]);
      if (t === "--") { i += 1; break; }
      if (/^-(?:i|o|e)$/.test(t) || /^--(?:input|output|error)$/.test(t)) { i += 2; continue; }
      if (t.startsWith("-")) { i += 1; continue; }
      break;
    }
    return i;
  }
  if (wrapper === "xargs") {
    while (i < tokens.length) {
      if (tokens[i].isRedir) break;
      const t = resolveTokenValue(tokens[i]);
      if (t === "--") { i += 1; break; }
      if (/^-(?:I|J|L|n|P|s|d|a|E)$/.test(t) || /^--(?:max-args|max-procs|replace|delimiter|arg-file|eof|max-lines|max-chars)$/.test(t)) { i += 2; continue; }
      if (t.startsWith("-")) { i += 1; continue; }
      break;
    }
    return i;
  }
  while (i < tokens.length) {
    if (tokens[i].isRedir) break;
    const t = resolveTokenValue(tokens[i]);
    if (t === "--") { i += 1; break; }
    if (/^-(?:a|f|o|c|n)$/.test(t)) { i += 2; continue; }
    if (t.startsWith("-")) { i += 1; continue; }
    break;
  }
  return i;
}

function parseShellSegment(seg) {
  const tokens = tokenizeShellSegment(seg);
  const redirTokens = [];
  const inputRedirTokens = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.isRedir && REDIR_OP_RE.test(tok.raw)) {
      if (STANDALONE_REDIR_RE.test(tok.raw) && i + 1 < tokens.length) {
        const target = tokens[i + 1];
        redirTokens.push(target);
        if (INPUT_REDIR_RE.test(tok.raw)) inputRedirTokens.push(target);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    const val = resolveTokenValue(tok);
    if (/^[A-Za-z_]\\w*=/.test(val)) {
      i += 1;
      continue;
    }
    const norm = normalizeProgramName(tok);
    if (WRAPPERS.has(norm) && i + 1 < tokens.length) {
      const nextIdx = skipWrapperArgs(norm, tokens, i + 1);
      if (nextIdx < tokens.length) {
        i = nextIdx;
        continue;
      }
      break;
    }
    break;
  }
  const program = normalizeProgramName(tokens[i]);
  const argTokens = [];
  for (let j = i + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (tok.isRedir && REDIR_OP_RE.test(tok.raw)) {
      if (STANDALONE_REDIR_RE.test(tok.raw) && j + 1 < tokens.length) {
        const target = tokens[j + 1];
        redirTokens.push(target);
        if (INPUT_REDIR_RE.test(tok.raw)) inputRedirTokens.push(target);
        j += 1;
      }
      continue;
    }
    argTokens.push(tok);
  }
  return {
    program,
    args: argTokens.map(resolveTokenValue),
    argTokens,
    redirTargets: redirTokens.map(resolveTokenValue),
    redirTokens,
    inputRedirTokens,
  };
}

function extractNestedShellCommand(program, args) {
  if (program === "eval") {
    return args.length > 0 ? args.join(" ") : null;
  }
  if (program === "cmd") {
    for (let i = 0; i < args.length; i += 1) {
      if (/^\\/[ck]$/i.test(args[i])) {
        const rest = args.slice(i + 1);
        return rest.length > 0 ? rest.join(" ") : null;
      }
    }
    return null;
  }
  if (program === "pwsh" || program === "powershell") {
    for (let i = 0; i < args.length; i += 1) {
      if (/^--?(?:c|command)$/i.test(args[i])) {
        const rest = args.slice(i + 1);
        return rest.length > 0 ? rest.join(" ") : null;
      }
    }
    return null;
  }
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") break;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a) && i + 1 < args.length) {
      return args[i + 1];
    }
  }
  return null;
}

function extractGitSubcommand(args) {
  let i = 0;
  while (i < args.length) {
    const t = args[i];
    if (t === "--") {
      i += 1;
      break;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(t)) {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  return { subcommand: (args[i] ?? "").toLowerCase(), rest: args.slice(i + 1) };
}

function isQuietSearch(program, searchArgs, gitSubcommand = "") {
  let re;
  if (program === "rg") {
    re = QUIET_SEARCH_RG;
  } else if (program === "git") {
    if (gitSubcommand === "diff") re = /^--quiet$/;
    else if (gitSubcommand === "grep") re = /^(?:-q|--(?:quiet|count|files-with-matches|files-without-match))$/;
    else return false;
  } else {
    re = QUIET_SEARCH_GREP;
  }
  for (let i = 0; i < searchArgs.length; i += 1) {
    const a = searchArgs[i];
    if (a === "--") break;
    if (a === "-e" || a === "-f" || a === "--regexp" || a === "--file") {
      i += 1;
      continue;
    }
    if (re.test(a)) return true;
  }
  return false;
}

function inspectInterpreterSecretLeak(program, args) {
  const isNode = program === "node" || program === "nodejs";
  const isBun = program === "bun";
  const isDeno = program === "deno";
  const isNodeLike = isNode || isBun || isDeno;
  const isPython = program.startsWith("python");
  const isPerlOrRuby = program === "perl" || program === "ruby";
  const isPhp = program === "php";
  const isPwsh = program === "pwsh" || program === "powershell";

  const valueFlags = isNode
    ? new Set([
        "-r", "--require", "--import", "--loader", "--experimental-loader",
        "--env-file", "--env-file-if-exists", "-C", "--conditions",
        "--input-type", "--title", "--watch-path", "--test-name-pattern",
      ])
    : isBun
      ? new Set([
          "-r", "--require", "--preload", "--env-file", "--env-file-if-exists",
          "--cwd", "--config", "-c", "--tsconfig-override", "--conditions",
        ])
      : isDeno
        ? new Set([
            "--env-file", "--config", "-c", "--import-map", "--lock", "--location", "--seed",
          ])
        : isPython
          ? new Set(["-W", "-X", "--check-hash-based-pycs"])
          : isPerlOrRuby
            ? new Set(["-r", "-I", "-C", "-E", "-F", "-K", "-W", "--encoding"])
            : isPhp
              ? new Set(["-c", "-d", "-f", "-z", "-S", "-t"])
              : isPwsh
                ? new Set([
                    "-file", "-f", "-workingdirectory", "-wd", "-executionpolicy", "-ep",
                    "-configurationname", "-inputformat", "-outputformat", "-settingsfile", "-windowstyle",
                  ])
                : new Set();

  let i = 0;
  if ((isBun || isDeno) && args[0] === "run") {
    i = 1;
  } else if (isDeno && args[0] === "eval") {
    for (let j = 1; j < args.length; j += 1) {
      const a = args[j];
      if (a === "--") {
        if (j + 1 < args.length && PRINT_CALL.test(args[j + 1])) {
          return "runs inline code that reads and prints a protected secret or .env file";
        }
        return null;
      }
      if (valueFlags.has(a)) {
        j += 1;
        continue;
      }
      if (a.startsWith("-")) continue;
      return PRINT_CALL.test(a)
        ? "runs inline code that reads and prints a protected secret or .env file"
        : null;
    }
    return null;
  }

  let hasLoopFlag = false;
  const inlineCodes = [];

  while (i < args.length) {
    const a = args[i];
    if (!a) {
      i += 1;
      continue;
    }
    if (a === "--") break;

    if (isPwsh) {
      const lower = a.toLowerCase();
      if (lower === "-c" || lower === "-command" || lower === "--command") {
        const rest = args.slice(i + 1).join(" ");
        if (rest) inlineCodes.push(rest);
        break;
      }
      if (/^--?command=/i.test(a)) {
        inlineCodes.push(a.slice(a.indexOf("=") + 1));
        i += 1;
        continue;
      }
      if (valueFlags.has(lower)) {
        i += 2;
        continue;
      }
      if (a.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }

    if (!a.startsWith("-") || a === "-") break;

    if (isPython && (a === "-m" || a.startsWith("-m"))) {
      break;
    }

    if (isNodeLike) {
      if (a === "-p" || a === "--print" || a.startsWith("--print=") || (!a.startsWith("--") && /^-[a-zA-Z]*p[a-zA-Z]*$/.test(a))) {
        return "runs inline code that prints a protected secret or .env file";
      }
      if (a === "-e" || a === "--eval") {
        if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
        i += 2;
        continue;
      }
      if (a.startsWith("--eval=")) {
        inlineCodes.push(a.slice("--eval=".length));
        i += 1;
        continue;
      }
      if (!a.startsWith("--") && /^-[a-zA-Z]*e[a-zA-Z]*$/.test(a)) {
        if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
        i += 2;
        continue;
      }
    } else if (isPython) {
      if (a === "-c") {
        if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
        break;
      }
      if (!a.startsWith("--") && /^-[a-zA-Z]*c/.test(a)) {
        const attached = a.slice(a.indexOf("c") + 1);
        if (attached) inlineCodes.push(attached);
        else if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
        break;
      }
    } else if (isPerlOrRuby) {
      if (!a.startsWith("--") && /^-[a-zA-Z]*p[a-zA-Z]*$/.test(a)) {
        return "runs inline code that prints a protected secret or .env file";
      }
      if (!a.startsWith("--") && /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) {
        hasLoopFlag = true;
      }
      if (program === "perl" && !a.startsWith("--") && /^-[a-zA-Z]*E/.test(a)) {
        if (hasLoopFlag) {
          return "runs inline code that prints a protected secret or .env file";
        }
        const attached = a.slice(a.indexOf("E") + 1);
        if (attached) {
          inlineCodes.push(attached);
          i += 1;
        } else {
          if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
          i += 2;
        }
        continue;
      }
      if (!a.startsWith("--") && /^-[a-zA-Z]*e/.test(a)) {
        if (hasLoopFlag) {
          return "runs inline code that prints a protected secret or .env file";
        }
        const attached = a.slice(a.indexOf("e") + 1);
        if (attached) {
          inlineCodes.push(attached);
          i += 1;
        } else {
          if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
          i += 2;
        }
        continue;
      }
      if (a === "--eval" || a.startsWith("--eval=")) {
        if (a.startsWith("--eval=")) {
          inlineCodes.push(a.slice("--eval=".length));
          i += 1;
        } else {
          if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
          i += 2;
        }
        continue;
      }
    } else if (isPhp) {
      if (a === "-r" || a === "-R" || a === "-B" || a === "-E") {
        if (i + 1 < args.length) inlineCodes.push(args[i + 1]);
        i += 2;
        continue;
      }
    }

    if (valueFlags.has(a)) {
      i += 2;
      continue;
    }
    i += 1;
  }

  if (hasLoopFlag && inlineCodes.length > 0) {
    return "runs inline code that prints a protected secret or .env file";
  }
  if (inlineCodes.some((code) => PRINT_CALL.test(code))) {
    return "runs inline code that reads and prints a protected secret or .env file";
  }
  return null;
}

function segmentSecretLeak(seg, fullText, envKeysPath, depth = 0) {
  const { program, args, argTokens, redirTokens, inputRedirTokens } = parseShellSegment(seg);
  if (isSanctionedInspector(seg, envKeysPath)) return null;

  if (SHELL_EVAL_PROGRAMS.has(program) && depth < 4) {
    const nested = extractNestedShellCommand(program, args);
    if (nested) {
      const nestedWhy = checkShellCommandText(nested, envKeysPath, depth + 1);
      if (nestedWhy) return nestedWhy;
    }
  }

  const allTokens = [...argTokens, ...redirTokens];
  const hasEnv =
    mentionsEnvFile(seg) ||
    globHitsEnvFile(seg) ||
    allTokens.some((tok) => mentionsEnvFile(\` \${tok.posix} \`) || globHitsEnvFile(\` \${tok.posix} \`));
  const hasSecretPath = allTokens.some(
    (tok) =>
      isProtectedSecretToken(tok) !== null ||
      (program === "dd" &&
        ((/^if=/i.test(tok.posix) && isProtectedSecretPath(tok.posix.slice(3)) !== null) ||
          (/^if=/i.test(tok.raw) && isProtectedSecretPath(tok.raw.slice(3)) !== null))),
  );
  if (!hasEnv && !hasSecretPath) return null;

  if (PRINTERS.has(program)) return "prints a protected secret or .env file";
  if (program === "sed" && !args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) {
    return "prints a protected secret or .env file";
  }
  if (SEARCHERS.has(program)) {
    if (program === "git") {
      const { subcommand, rest } = extractGitSubcommand(args);
      if (/^(?:grep|show|diff|log|blame)$/.test(subcommand) && !isQuietSearch("git", rest, subcommand)) {
        return "prints matching lines of a protected secret or .env file";
      }
    } else if (!isQuietSearch(program, args)) {
      return "prints matching lines of a protected secret or .env file";
    }
  }
  if (COPIERS.has(program)) {
    const isSecretTok = (tok) =>
      isProtectedSecretToken(tok) !== null ||
      mentionsEnvFile(\` \${tok.posix} \`) ||
      mentionsEnvFile(\` \${tok.raw} \`);
    if (program === "dd") {
      const hasIfFlag = argTokens.some((tok) => /^if=/i.test(tok.posix) || /^if=/i.test(tok.raw));
      const readsSecretIf = argTokens.some(
        (tok) =>
          (/^if=/i.test(tok.posix) &&
            (isProtectedSecretPath(tok.posix.slice(3)) !== null || mentionsEnvFile(\` \${tok.posix.slice(3)} \`))) ||
          (/^if=/i.test(tok.raw) &&
            (isProtectedSecretPath(tok.raw.slice(3)) !== null || mentionsEnvFile(\` \${tok.raw.slice(3)} \`))),
      );
      if (readsSecretIf || (!hasIfFlag && inputRedirTokens.some(isSecretTok))) {
        return "reads or copies a protected secret or .env file";
      }
    } else {
      let targetDir = null;
      const paths = [];
      let afterDoubleDash = false;
      for (let i = 0; i < argTokens.length; i += 1) {
        const tok = argTokens[i];
        const a = resolveTokenValue(tok);
        if (!a) continue;
        if (!afterDoubleDash && a === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && (program === "cp" || program === "mv" || program === "install")) {
          if (a === "-t" || a === "--target-directory") {
            targetDir = argTokens[i + 1] ?? { raw: "", posix: "" };
            i += 1;
            continue;
          }
          if (a.startsWith("--target-directory=")) {
            const pVal = tok.posix.startsWith("--target-directory=")
              ? tok.posix.slice("--target-directory=".length)
              : a.slice("--target-directory=".length);
            const rVal = tok.raw.startsWith("--target-directory=")
              ? tok.raw.slice("--target-directory=".length)
              : a.slice("--target-directory=".length);
            targetDir = { raw: rVal, posix: pVal };
            continue;
          }
          if (/^-[a-zA-Z]*t/.test(a)) {
            const tIdx = a.indexOf("t");
            const inlineTarget = a.slice(tIdx + 1);
            if (inlineTarget) {
              targetDir = { raw: inlineTarget, posix: inlineTarget };
            } else {
              targetDir = argTokens[i + 1] ?? { raw: "", posix: "" };
              i += 1;
            }
            continue;
          }
        }
        if (!afterDoubleDash && a.startsWith("-")) continue;
        paths.push(tok);
      }
      if (targetDir !== null) {
        if (paths.some(isSecretTok) && !isSecretTok(targetDir)) {
          return "copies a protected secret or .env file to a readable file";
        }
      } else {
        const dest = paths.at(-1);
        if (paths.length >= 2 && paths.slice(0, -1).some(isSecretTok) && !isSecretTok(dest)) {
          return "copies a protected secret or .env file to a readable file";
        }
      }
    }
  }
  if (SENDERS.has(program)) return "sends a protected secret or .env file over the network";
  if (INTERPRETERS.test(program)) {
    const why = inspectInterpreterSecretLeak(program, args);
    if (why) return why;
  }
  if (
    hasEnv &&
    (inputRedirTokens.some((tok) => isProtectedSecretToken(tok) !== null || mentionsEnvFile(\` \${tok.posix} \`)) ||
      /<\\s*\\S*\\.env/.test(seg)) &&
    VAR_PRINT.test(fullText)
  ) {
    return "reads an env file and prints variables";
  }
  return null;
}

function checkShellCommandText(cmd, envKeysPath, depth = 0) {
  if (depth > 4 || typeof cmd !== "string" || !cmd.trim()) return null;
  for (const seg of splitShellSegments(cmd)) {
    const why = segmentSecretLeak(seg, cmd, envKeysPath, depth);
    if (why) return why;
  }
  if (LOADS_ENV.test(cmd) && VAR_PRINT.test(cmd)) {
    return "loads a .env file and prints environment variables";
  }
  return null;
}

function checkSecretShield(info, envKeysPath, env) {
  if (env.HARPIA_SECRET_SHIELD_BYPASS === "1") return null;
  if (SHELL_TOOLS.has(info.toolLower)) {
    const cmd = extractShellCommand(info.toolInput);
    if (!cmd) return null;
    const why = checkShellCommandText(cmd, envKeysPath, 0);
    if (why) {
      return {
        guardId: "secret-shield",
        reason:
          \`Blocked shell command because it \${why}. \` +
          \`Using a .env without printing is allowed (e.g. \\\`--env-file .env\\\` or \\\`set -a; . ./.env; set +a; <cmd>\\\`). \` +
          \`For .env key names and filled/empty status run \\\`node "\${envKeysPath}" <file>\\\`, or use Harpia Vault.\`,
      };
    }
    return null;
  }

  const paths = collectPathValues(info.toolInput);
  for (const p of paths) {
    const matched = isProtectedSecretPath(p);
    if (matched) {
      return {
        guardId: "secret-shield",
        reason:
          \`Blocked \${info.toolName || "tool"} on protected secret file (matched "\${matched}"). \` +
          \`Agents must not open .env or secret files directly. For .env key names and filled/empty status run \\\`node "\${envKeysPath}" <file>\\\`, or use Harpia Vault.\`,
      };
    }
  }
  return null;
}

function findNearestGitEntry(startDir) {
  let current = resolve(startDir);
  for (;;) {
    const dotGit = resolve(current, ".git");
    if (existsSync(dotGit)) return dotGit;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function hasUnmanagedWorktreeAdd(cmd, depth = 0) {
  if (depth > 4 || typeof cmd !== "string" || !cmd.trim()) return false;
  for (const seg of splitShellSegments(cmd)) {
    const { program, args } = parseShellSegment(seg);
    if (SHELL_EVAL_PROGRAMS.has(program) && depth < 4) {
      const nested = extractNestedShellCommand(program, args);
      if (nested && hasUnmanagedWorktreeAdd(nested, depth + 1)) return true;
    }
    if (program === "git") {
      const { subcommand, rest } = extractGitSubcommand(args);
      if (subcommand === "worktree") {
        const action = rest.find((t) => t && !t.startsWith("-"))?.toLowerCase();
        if (action === "add") return true;
      }
    }
  }
  return false;
}

function checkMainCheckout(info, env) {
  if (SHELL_TOOLS.has(info.toolLower)) {
    if (env.HARPIA_ALLOW_UNMANAGED_WORKTREE === "1") return null;
    const cmd = extractShellCommand(info.toolInput);
    if (cmd && hasUnmanagedWorktreeAdd(cmd, 0)) {
      return {
        guardId: "main-checkout",
        reason:
          'Blocked raw "git worktree add" command. Use harpia_worktree_handoff, harpia_worktree_add_repo, or harpia_thread_launch to create managed worktrees.',
      };
    }
    return null;
  }

  if (!WRITE_TOOLS.has(info.toolLower)) return null;
  if (env.HARPIA_ALLOW_MAIN_EDIT === "1") return null;
  if (hasAffirmativeGrant(info.userText, MAIN_EDIT_GRANT_RE)) return null;

  const candidate = extractWritePath(info.toolInput);
  if (!candidate) return null;

  const absPath = resolve(info.cwd, candidate);
  const dotGit = findNearestGitEntry(dirname(absPath));
  if (!dotGit) return null;

  let stat;
  try {
    stat = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;

  try {
    const head = readFileSync(resolve(dotGit, "HEAD"), "utf8").trim();
    if (PROTECTED_REFS.has(head)) {
      const branch = head.replace("ref: refs/heads/", "");
      return {
        guardId: "main-checkout",
        reason:
          \`Editing files directly on the primary "\${branch}" checkout is blocked. \` +
          \`Call harpia_worktree_handoff first to move into an isolated worktree, or ask the user to explicitly grant editing on main.\`,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function extractEditSegments(toolInput) {
  const segments = [];
  if (typeof toolInput.CodeContent === "string") {
    segments.push({ removed: "", added: toolInput.CodeContent });
  } else if (typeof toolInput.code_content === "string") {
    segments.push({ removed: "", added: toolInput.code_content });
  } else if (typeof toolInput.Content === "string") {
    segments.push({ removed: "", added: toolInput.Content });
  } else if (typeof toolInput.content === "string") {
    segments.push({ removed: "", added: toolInput.content });
  } else if (typeof toolInput.ReplacementContent === "string") {
    segments.push({
      removed: String(toolInput.TargetContent ?? toolInput.target_content ?? ""),
      added: toolInput.ReplacementContent,
    });
  } else if (typeof toolInput.replacement_content === "string") {
    segments.push({
      removed: String(toolInput.target_content ?? toolInput.TargetContent ?? ""),
      added: toolInput.replacement_content,
    });
  } else if (typeof toolInput.Replacement === "string") {
    segments.push({ removed: String(toolInput.Target || ""), added: toolInput.Replacement });
  } else if (typeof toolInput.new_string === "string") {
    segments.push({ removed: String(toolInput.old_string || ""), added: toolInput.new_string });
  } else if (Array.isArray(toolInput.ReplacementChunks)) {
    for (const e of toolInput.ReplacementChunks) {
      segments.push({
        removed: String(e?.TargetContent ?? e?.target_content ?? ""),
        added: String(e?.ReplacementContent ?? e?.replacement_content ?? ""),
      });
    }
  } else if (Array.isArray(toolInput.replacement_chunks)) {
    for (const e of toolInput.replacement_chunks) {
      segments.push({
        removed: String(e?.target_content ?? e?.TargetContent ?? ""),
        added: String(e?.replacement_content ?? e?.ReplacementContent ?? ""),
      });
    }
  } else if (Array.isArray(toolInput.Edits)) {
    for (const e of toolInput.Edits) {
      segments.push({ removed: String(e?.Target || ""), added: String(e?.Replacement || "") });
    }
  } else if (Array.isArray(toolInput.edits)) {
    for (const e of toolInput.edits) {
      segments.push({ removed: String(e?.old_string || ""), added: String(e?.new_string || "") });
    }
  }
  return segments;
}

function countMatches(text, re) {
  const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : \`\${re.flags}g\`);
  return (text.match(globalRe) || []).length;
}

function checkTestTamperPreToolUse(info, env) {
  if (!WRITE_TOOLS.has(info.toolLower)) return null;
  if (env.HARPIA_ALLOW_TEST_TAMPER === "1") return null;
  if (hasAffirmativeGrant(info.userText, TEST_TAMPER_GRANT_RE)) return null;

  const filePath = extractWritePath(info.toolInput);
  if (!filePath || !TEST_FILE_RE.test(filePath)) return null;

  const hits = [];
  for (const seg of extractEditSegments(info.toolInput)) {
    for (const pat of TAMPER_PATTERNS) {
      if (countMatches(seg.added, pat.re) > countMatches(seg.removed, pat.re)) {
        hits.push(pat.label);
      }
    }
  }
  if (hits.length === 0) return null;
  return {
    guardId: "test-tamper",
    reason:
      \`Blocked adding \${[...new Set(hits)].join(", ")} in test file "\${filePath}". \` +
      \`Fix the root cause or stop and report blockers instead of weakening tests.\`,
  };
}

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5000 });
}

function tail(text, n) {
  const lines = text.replace(/\\r\\n/g, "\\n").split("\\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n).join("\\n");
}

function findGitRoot(startDir) {
  if (!startDir || !existsSync(startDir)) return null;
  const r = git(startDir, ["rev-parse", "--show-toplevel"]);
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim() || null;
}

function unquotePorcelainPath(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parsePorcelainEntries(porcelain) {
  const entries = [];
  for (const rawLine of porcelain.split("\\n")) {
    const line = rawLine.replace(/\\r$/, "");
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    let rest = line.slice(3);
    if (
      (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") &&
      rest.includes(" -> ")
    ) {
      rest = rest.slice(rest.lastIndexOf(" -> ") + 4);
    }
    const filePath = unquotePorcelainPath(rest);
    if (!filePath) continue;
    entries.push({ status, filePath });
  }
  return entries;
}

function checkTestTamperStopDiff(repoRoot, env, userText = "") {
  if (env.HARPIA_ALLOW_TEST_TAMPER === "1") return null;
  if (hasAffirmativeGrant(userText, TEST_TAMPER_GRANT_RE)) return null;
  const statusRes = git(repoRoot, ["-c", "core.quotepath=false", "status", "--porcelain", "-uall"]);
  if (statusRes.error || statusRes.status !== 0) return null;

  const entries = parsePorcelainEntries(statusRes.stdout).filter((e) => TEST_FILE_RE.test(e.filePath));
  if (entries.length === 0) return null;

  const hits = [];
  const untrackedTests = entries.filter((e) => e.status === "??").map((e) => e.filePath);
  const trackedTests = entries.filter((e) => e.status !== "??" && e.status !== "!!").map((e) => e.filePath);

  for (const filePath of untrackedTests) {
    let content = "";
    try {
      content = readFileSync(resolve(repoRoot, filePath), "utf8");
    } catch {
      continue;
    }
    for (const pat of TAMPER_PATTERNS) {
      if (pat.re.test(content)) {
        hits.push(\`\${filePath}: \${pat.label}\`);
      }
    }
  }

  if (trackedTests.length > 0) {
    let diffOutput = "";
    const diffHead = git(repoRoot, ["-c", "core.quotepath=false", "diff", "HEAD", "-U0", "--", ...trackedTests]);
    if (!diffHead.error && diffHead.status === 0) {
      diffOutput = diffHead.stdout || "";
    } else {
      const diffCached = git(repoRoot, ["-c", "core.quotepath=false", "diff", "--cached", "-U0", "--", ...trackedTests]);
      const diffWork = git(repoRoot, ["-c", "core.quotepath=false", "diff", "-U0", "--", ...trackedTests]);
      diffOutput = \`\${!diffCached.error && diffCached.status === 0 ? diffCached.stdout || "" : ""}\\n\${!diffWork.error && diffWork.status === 0 ? diffWork.stdout || "" : ""}\`;
    }
    const perFile = new Map();
    const getCounts = (file) => {
      let entry = perFile.get(file);
      if (!entry) {
        entry = TAMPER_PATTERNS.map(() => ({ added: 0, removed: 0 }));
        perFile.set(file, entry);
      }
      return entry;
    };
    let currentFile = "";
    let inHunk = false;
    for (const rawLine of diffOutput.split("\\n")) {
      const line = rawLine.replace(/\\r$/, "");
      if (line.startsWith("diff --git ")) {
        currentFile = "";
        inHunk = false;
      } else if (line.startsWith("+++ b/")) {
        currentFile = line.slice(6);
        inHunk = false;
      } else if (line.startsWith('+++ "b/') && line.endsWith('"')) {
        currentFile = line.slice(7, -1);
        inHunk = false;
      } else if (line.startsWith("+++ /dev/null")) {
        currentFile = "";
        inHunk = false;
      } else if (line.startsWith("@@ ")) {
        inHunk = true;
      } else if (!inHunk || !currentFile) {
        continue;
      } else if (line.startsWith("+")) {
        const addedLine = line.slice(1);
        const counts = getCounts(currentFile);
        for (let idx = 0; idx < TAMPER_PATTERNS.length; idx += 1) {
          counts[idx].added += countMatches(addedLine, TAMPER_PATTERNS[idx].re);
        }
      } else if (line.startsWith("-")) {
        const removedLine = line.slice(1);
        const counts = getCounts(currentFile);
        for (let idx = 0; idx < TAMPER_PATTERNS.length; idx += 1) {
          counts[idx].removed += countMatches(removedLine, TAMPER_PATTERNS[idx].re);
        }
      }
    }
    for (const [filePath, counts] of perFile.entries()) {
      for (let idx = 0; idx < TAMPER_PATTERNS.length; idx += 1) {
        if (counts[idx].added > counts[idx].removed) {
          hits.push(\`\${filePath}: \${TAMPER_PATTERNS[idx].label}\`);
        }
      }
    }
  }

  if (hits.length === 0) return null;
  return {
    guardId: "test-tamper",
    reason:
      \`Newly added test tampering found in git diff:\\n\` +
      hits.slice(0, 10).map((h) => \`  - \${h}\`).join("\\n") +
      \`\\nRemove .skip/.only/xit/@ts-nocheck/eslint-disable and fix the root cause before finishing.\`,
  };
}

function parseLenientJson(input) {
  const withoutBom = input.startsWith("\\uFEFF") ? input.slice(1) : input;
  let stripped = withoutBom.replace(
    /("(?:[^"\\\\]|\\\\.)*")|\\/\\/[^\\r\\n]*|\\/\\*[\\s\\S]*?\\*\\//g,
    (match, stringLiteral) => (stringLiteral ? match : " "),
  );
  stripped = stripped.replace(
    /("(?:[^"\\\\]|\\\\.)*")|([[{]\\s*,)|,(\\s*[}\\]])/g,
    (match, stringLiteral, leadingComma, bracket) =>
      stringLiteral || leadingComma ? match : (bracket ?? ""),
  );
  return JSON.parse(stripped);
}

function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function collectStopRoots(input) {
  const raw = [];
  if (typeof input?.cwd === "string" && input.cwd.trim()) raw.push(input.cwd.trim());
  if (Array.isArray(input?.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim()) raw.push(p.trim());
    }
  }
  if (raw.length === 0) raw.push(process.cwd());
  const seen = new Set();
  const roots = [];
  for (const r of raw) {
    const key = canonicalPath(r);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(resolve(r));
    }
  }
  return roots;
}

function findStopGateCandidatesForRoot(root) {
  const seen = new Set();
  const candidates = [];
  const add = (filePath, projectDir, label) => {
    const key = canonicalPath(filePath);
    if (seen.has(key) || !existsSync(filePath)) return;
    seen.add(key);
    candidates.push({ filePath, key, projectDir, label });
  };
  let dir = resolve(root);
  const hasGitBoundary = findNearestGitEntry(dir) !== null;
  for (let i = 0; i < 40; i += 1) {
    add(join(dir, "harpia.json"), dir, "harpia.json");
    add(join(dir, ".trust-pyramid", "config.json"), dir, ".trust-pyramid/config.json");
    if (!hasGitBoundary || existsSync(join(dir, ".git"))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return candidates;
}

function headState(projectDir) {
  const head = git(projectDir, ["rev-parse", "HEAD"]);
  const dir = git(projectDir, ["rev-parse", "--absolute-git-dir"]);
  if (head.error || head.status !== 0 || dir.error || dir.status !== 0) return null;
  return { head: head.stdout.trim(), file: join(dir.stdout.trim(), STOP_GATE_HEAD_FILE) };
}

function treeChanged(projectDir) {
  const r = git(projectDir, ["status", "--porcelain"]);
  if (r.error || r.status !== 0) return true;
  if (r.stdout.trim() !== "") return true;
  const state = headState(projectDir);
  if (!state) return true;
  try {
    return readFileSync(state.file, "utf8").trim() !== state.head;
  } catch {
    return true;
  }
}

function checkProjectStopGate(startDirs, env) {
  const rootList = [];
  const seenRoots = new Set();
  const addRoot = (r) => {
    if (typeof r !== "string" || !r.trim()) return;
    const key = canonicalPath(r.trim());
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    rootList.push(resolve(r.trim()));
  };
  if (env.CLAUDE_PROJECT_DIR) addRoot(env.CLAUDE_PROJECT_DIR);
  const dirs = Array.isArray(startDirs) ? startDirs : [startDirs];
  for (const d of dirs) addRoot(d);

  const validatedNoGate = new Set();
  const ranGate = new Set();

  for (const root of rootList) {
    const candidates = findStopGateCandidatesForRoot(root);
    if (candidates.length === 0) continue;

    let found = null;
    let gate = undefined;
    for (const candidate of candidates) {
      if (ranGate.has(candidate.key)) {
        found = null;
        gate = undefined;
        break;
      }
      if (validatedNoGate.has(candidate.key)) continue;
      let config;
      try {
        config = parseLenientJson(readFileSync(candidate.filePath, "utf8"));
      } catch (err) {
        return {
          guardId: "stop-gate",
          reason: \`\${candidate.label} is not valid JSON (\${err?.message || err}). Fix the file before finishing.\`,
        };
      }
      const candidateGate = config && typeof config === "object" ? config.stopGate : undefined;
      if (candidateGate !== undefined && candidateGate !== null) {
        found = candidate;
        gate = candidateGate;
        break;
      }
      validatedNoGate.add(candidate.key);
    }
    if (!found || gate === undefined || gate === null) continue;
    ranGate.add(found.key);

    if (typeof gate !== "object" || Array.isArray(gate)) {
      return { guardId: "stop-gate", reason: \`"stopGate" in \${found.label} must be an object like {"command": "npm test"}.\` };
    }
    if (gate.command === undefined) continue;
    if (typeof gate.command !== "string" || gate.command.trim() === "") {
      return { guardId: "stop-gate", reason: \`"stopGate.command" in \${found.label} must be a non-empty string.\` };
    }
    if (gate.timeoutSeconds !== undefined && !(Number.isFinite(gate.timeoutSeconds) && gate.timeoutSeconds > 0 && gate.timeoutSeconds <= STOP_GATE_MAX_TIMEOUT_S)) {
      return {
        guardId: "stop-gate",
        reason: \`"stopGate.timeoutSeconds" in \${found.label} must be between 1 and \${STOP_GATE_MAX_TIMEOUT_S}.\`,
      };
    }
    if (gate.onlyWhenChanged !== undefined && typeof gate.onlyWhenChanged !== "boolean") {
      return { guardId: "stop-gate", reason: \`"stopGate.onlyWhenChanged" in \${found.label} must be true or false.\` };
    }

    const onlyWhenChanged = gate.onlyWhenChanged !== false;
    if (onlyWhenChanged && !treeChanged(found.projectDir)) continue;

    const timeoutS = gate.timeoutSeconds ?? STOP_GATE_DEFAULT_TIMEOUT_S;
    const child = spawnSync(gate.command, {
      cwd: found.projectDir,
      shell: true,
      encoding: "utf8",
      timeout: timeoutS * 1000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!child.error && child.status === 0) {
      const state = headState(found.projectDir);
      if (state) {
        try {
          writeFileSync(state.file, \`\${state.head}\\n\`);
        } catch {}
      }
      continue;
    }

    const combined = \`\${child.stdout || ""}\\n\${child.stderr || ""}\`;
    const why = child.error?.code === "ETIMEDOUT"
      ? \`timed out after \${timeoutS}s\`
      : child.error
        ? \`could not start (\${child.error.message})\`
        : \`exited with \${child.status}\`;
    return {
      guardId: "stop-gate",
      reason:
        \`Project verification command failed (\${why}): \${gate.command}\\n\` +
        \`Last \${STOP_GATE_TAIL_LINES} lines:\\n\${tail(combined, STOP_GATE_TAIL_LINES)}\\n\` +
        \`Fix the failure and rerun before finishing.\`,
    };
  }
  return null;
}

export function evaluateHook({ input, event, harness, env = process.env }) {
  if (env.HARPIA_GUARD_BYPASS === "1") return null;

  const cfg = loadGuardConfig(env);
  if (!cfg.ok) {
    return event === "PreToolUse" ? { guardId: "config", reason: cfg.error } : null;
  }

  const info = extractToolInfo(input);
  if (event === "PreToolUse") {
    if (cfg.guards.secretShield) {
      const hit = checkSecretShield(info, cfg.envKeysPath, env);
      if (hit) return hit;
    }
    if (cfg.guards.mainCheckout) {
      const hit = checkMainCheckout(info, env);
      if (hit) return hit;
    }
    if (cfg.guards.testTamper) {
      const hit = checkTestTamperPreToolUse(info, env);
      if (hit) return hit;
    }
    return null;
  }

  if (event === "Stop") {
    if (input?.stop_hook_active === true || input?.continuationActive === true) return null;
    if (harness === "antigravity" && input?.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
      return null;
    }
    const stopRoots = collectStopRoots(input);
    if (cfg.guards.testTamper) {
      const seenRepoRoots = new Set();
      for (const root of stopRoots) {
        const repoRoot = findGitRoot(root);
        if (!repoRoot) continue;
        const key = canonicalPath(repoRoot);
        if (seenRepoRoots.has(key)) continue;
        seenRepoRoots.add(key);
        const hit = checkTestTamperStopDiff(repoRoot, env, info.userText);
        if (hit) return hit;
      }
    }
    if (cfg.guards.stopGate) {
      const hit = checkProjectStopGate(stopRoots, env);
      if (hit) return hit;
    }
    return null;
  }

  return null;
}

export function runHook({ stdin, harness = "antigravity", event = "PreToolUse", env = process.env }) {
  let input = {};
  try {
    const parsed = JSON.parse(stdin || "{}");
    input = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    input = {};
  }

  const hit = evaluateHook({ input, event, harness, env });
  if (!hit) {
    if (harness === "antigravity") {
      return {
        stdout: event === "Stop" ? \`\${JSON.stringify({ decision: "" })}\\n\` : "{}\\n",
        stderr: "",
        code: 0,
      };
    }
    return { stdout: "", stderr: "", code: 0 };
  }

  const message = \`[harpia:\${hit.guardId}] \${hit.reason}\`;
  if (harness === "claude") {
    if (event === "Stop") {
      return { stdout: "", stderr: \`\${message}\\n\`, code: 2 };
    }
    return {
      stdout: \`\${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: message,
        },
      })}\\n\`,
      stderr: "",
      code: 0,
    };
  }

  return {
    stdout: \`\${JSON.stringify({
      decision: event === "Stop" ? "continue" : "deny",
      reason: message,
    })}\\n\`,
    stderr: "",
    code: 0,
  };
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isEntryPoint()) {
  const flag = (name, fallback) => {
    const i = process.argv.indexOf(name);
    return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
  };
  const harness = flag("--harness", "antigravity");
  const event = flag("--event", "PreToolUse");
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const out = runHook({ stdin: Buffer.concat(chunks).toString("utf8"), harness, event });
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exit(out.code);
}
`;
