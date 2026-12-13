const VALID_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export interface ParsedDotEnvEntry {
  readonly name: string;
  readonly value: string;
}

export interface ParsedDotEnvResult {
  readonly entries: ReadonlyArray<ParsedDotEnvEntry>;
  readonly warnings: ReadonlyArray<string>;
}

function unescapeDoubleQuoted(raw: string): string {
  let result = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "n") {
        result += "\n";
        i++;
        continue;
      }
      if (next === "r") {
        result += "\r";
        i++;
        continue;
      }
      if (next === "t") {
        result += "\t";
        i++;
        continue;
      }
      if (next === '"' || next === "\\" || next === "$") {
        result += next;
        i++;
        continue;
      }
    }
    result += ch;
  }
  return result;
}

function stripInlineComment(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

export function parseDotEnv(content: string): ParsedDotEnvResult {
  const normalized = content.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  const byName = new Map<string, string>();
  const warnings: Array<string> = [];

  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const trimmed = lines[index]!.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trimStart()
      : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      warnings.push(`Line ${lineNumber}: skipped entry without '='.`);
      continue;
    }

    const name = withoutExport.slice(0, eqIndex).trim();
    if (!VALID_ENV_KEY_PATTERN.test(name) || name.length > 128) {
      warnings.push(`Line ${lineNumber}: skipped invalid key name '${name}'.`);
      continue;
    }

    let rawValue = withoutExport.slice(eqIndex + 1).trimStart();
    let value: string;

    if (rawValue.startsWith('"')) {
      let body = rawValue.slice(1);
      let closed = false;
      let acc = "";
      while (true) {
        let escaped = false;
        let closingPos = -1;
        for (let i = 0; i < body.length; i++) {
          const ch = body[i]!;
          if (escaped) {
            escaped = false;
            continue;
          }
          if (ch === "\\") {
            escaped = true;
            continue;
          }
          if (ch === '"') {
            closingPos = i;
            break;
          }
        }
        if (closingPos !== -1) {
          acc += body.slice(0, closingPos);
          closed = true;
          break;
        }
        acc += body;
        if (index + 1 >= lines.length) {
          break;
        }
        acc += "\n";
        index++;
        body = lines[index]!;
      }
      if (!closed) {
        warnings.push(`Line ${lineNumber}: unterminated double-quoted value for '${name}'.`);
      }
      value = unescapeDoubleQuoted(acc);
    } else if (rawValue.startsWith("'")) {
      let body = rawValue.slice(1);
      let closed = false;
      let acc = "";
      while (true) {
        const closingPos = body.indexOf("'");
        if (closingPos !== -1) {
          acc += body.slice(0, closingPos);
          closed = true;
          break;
        }
        acc += body;
        if (index + 1 >= lines.length) {
          break;
        }
        acc += "\n";
        index++;
        body = lines[index]!;
      }
      if (!closed) {
        warnings.push(`Line ${lineNumber}: unterminated single-quoted value for '${name}'.`);
      }
      value = acc;
    } else {
      value = stripInlineComment(rawValue);
    }

    byName.set(name, value);
  }

  return {
    entries: Array.from(byName.entries()).map(([name, value]) => ({ name, value })),
    warnings,
  };
}
