#!/usr/bin/env node
// Deterministic structural and style linter for Harpia release notes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ALLOWED_H2 = new Set([
  "Highlights",
  "Added",
  "Changed",
  "Fixed",
  "Security",
  "Breaking Changes",
  "Platforms",
  "Full Changelog",
]);

const BANNED_PATTERNS = [
  { id: "em-en-dash", regex: /[\u2013\u2014]/, message: "No em dash or en dash allowed." },
  { id: "dash-substitute", regex: /\s--\s/, message: "No spaced '--' dash substitute allowed." },
  { id: "semicolon", regex: /;/, message: "No semicolons allowed." },
  {
    id: "bold-labeled-bullet",
    regex: /^\s*[-*]\s+\*\*[^*]+\*\*\s*:/,
    message: "No bold-labeled bullets ('- **Label**: ...'); start with an imperative verb.",
  },
  {
    id: "raw-commit-prefix",
    regex: /^\s*[-*]\s+(?:feat|fix|chore|refactor|ci|docs|test)(?:\([^)]*\))?:/,
    message: "Do not paste raw conventional commit prefixes into user-facing release notes.",
  },
  {
    id: "ai-hype-word",
    regex:
      /\b(?:seamlessly|comprehensive|robust|leverage|leveraging|empower|empowering|game-changing|delve|worth noting)\b/i,
    message: "Avoid inflated AI vocabulary; state the concrete behavior instead.",
  },
  {
    id: "trailing-gerund",
    regex: /,\s+(?:ensuring|providing|enabling|improving|making|delivering|allowing)\b/i,
    message: "Avoid trailing gerund explainer clauses; state the consequence directly.",
  },
];

function lintReleaseNotes(text) {
  const errors = [];
  const lines = text.split(/\r?\n/);

  const h2Headings = [];
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      const heading = h2[1];
      h2Headings.push(heading);
      if (!ALLOWED_H2.has(heading)) {
        errors.push(
          `Line ${lineNo}: Unknown H2 heading "## ${heading}". Allowed: ${[...ALLOWED_H2].join(", ")}`,
        );
      }
      continue;
    }

    for (const rule of BANNED_PATTERNS) {
      if (rule.regex.test(line)) {
        errors.push(`Line ${lineNo} [${rule.id}]: ${rule.message}`);
      }
    }

    // Inline colon check outside URLs, headings, and lines ending with ':'
    const withoutUrls = line.replace(/https?:\/\/\S+/g, "").replace(/`[^`]*`/g, "");
    if (!/:\s*$/.test(withoutUrls) && /:\s+\S/.test(withoutUrls)) {
      errors.push(`Line ${lineNo} [inline-colon]: Avoid mid-sentence colons in prose.`);
    }
  }

  if (!h2Headings.includes("Highlights")) {
    errors.push('Missing required "## Highlights" section.');
  }
  if (!h2Headings.some((h) => h === "Added" || h === "Changed" || h === "Fixed")) {
    errors.push('Include at least one of "## Added", "## Changed", or "## Fixed".');
  }
  if (!h2Headings.includes("Full Changelog")) {
    errors.push('Missing required "## Full Changelog" section.');
  }
  if (!/https:\/\/github\.com\/Harpia-Studio\/harpia\/compare\/v[^\s]+/.test(text)) {
    errors.push('Missing GitHub compare URL under "## Full Changelog".');
  }

  return errors;
}

const fileArg = process.argv[2];
if (!fileArg) {
  console.error("Usage: node lint-release-notes.mjs <release-notes-file>");
  process.exit(2);
}

const resolved = NodePath.resolve(fileArg);
if (!NodeFS.existsSync(resolved)) {
  console.error(`File not found: ${resolved}`);
  process.exit(2);
}

const content = NodeFS.readFileSync(resolved, "utf8");
const errors = lintReleaseNotes(content);
if (errors.length > 0) {
  console.error(`Release notes lint failed with ${errors.length} issue(s):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`PASS: ${NodePath.basename(resolved)} conforms to the Harpia release notes contract.`);
