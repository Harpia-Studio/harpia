import type { StudioLintIssue, StudioLintReport } from "@harpia/contracts";

interface LintRule {
  readonly id: string;
  readonly severity: "error" | "warning" | "info";
  readonly pattern: RegExp;
  readonly message: string;
  readonly guard?: (line: string, fullText: string) => boolean;
}

const LINT_RULES: ReadonlyArray<LintRule> = [
  // Errors — hard craft/functional defects
  {
    id: "inert-href",
    severity: "error",
    pattern: /\bhref\s*=\s*["']#["']/,
    message: "Inert href='#' link. Use a real destination or a <button type='button'>.",
  },
  {
    id: "inert-handler",
    severity: "error",
    pattern: /\bon(?:Click|Submit)\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/,
    message: "Empty click/submit handler leaves a dead control.",
  },
  {
    id: "inert-placeholder-cta",
    severity: "error",
    pattern: /<(?:button|a)\b[^>]*>[^<]*(?:\bTODO\b|coming\s+soon)[^<]*<\/(?:button|a)>/i,
    message: "Placeholder 'TODO' or 'coming soon' inside an interactive button or link.",
  },
  {
    id: "pinch-zoom-lock",
    severity: "error",
    pattern: /user-scalable\s*=\s*no|maximum-scale\s*=\s*1(?:\.0)?\b/i,
    message: "Viewport disables pinch-zoom accessibility.",
  },
  {
    id: "transition-all",
    severity: "error",
    pattern: /\btransition-all\b|transition\s*:\s*all\b/,
    message: "Avoid 'transition: all' / 'transition-all'; animate explicit properties only.",
  },
  {
    id: "reduced-motion-kill",
    severity: "error",
    pattern: /animation-duration\s*:\s*0\.01ms|transition-duration\s*:\s*0\.01ms/i,
    message: "Avoid global 0.01ms reduced-motion kill; disable motion cleanly per animation.",
  },
  {
    id: "paste-blocked",
    severity: "error",
    pattern: /\bonPaste\s*=\s*\{[^}]*preventDefault\s*\(/,
    message: "Blocking paste breaks password managers and user workflows.",
  },

  // Warnings — AI slop & layout traps
  {
    id: "unguarded-outline-none",
    severity: "warning",
    pattern: /\boutline-none\b/,
    guard: (line) => !/focus-visible:|ring-/.test(line),
    message: "outline-none without a visible focus-visible ring harms keyboard accessibility.",
  },
  {
    id: "scale-zero-entrance",
    severity: "warning",
    pattern: /\bscale-0\b|scale\(\s*0\s*\)/,
    message: "Avoid scale(0) entrance animations; use subtle scale(0.96) + opacity.",
  },
  {
    id: "viewport-width-trap",
    severity: "warning",
    pattern: /\b100vw\b|overflow-x\s*:\s*hidden\b/,
    message: "Prefer 100% / overflow-x: clip to prevent scrollbar spill and sticky breakage.",
  },
  {
    id: "ai-slop-gradient-text",
    severity: "warning",
    pattern: /\bbg-clip-text\b/,
    message: "Gradient clip text often reads as generic AI chrome; verify intentionality.",
  },
  {
    id: "side-stripe-card",
    severity: "warning",
    pattern: /\bborder-l-4\b/,
    guard: (line) => /\brounded/.test(line),
    message: "border-l-4 side-stripe on rounded card is a common AI dashboard cliche.",
  },
  {
    id: "ai-slop-decoration",
    severity: "warning",
    pattern: /\banimate-ping\b/,
    message: "Continuous animate-ping repaints on high-refresh displays; avoid decorative pings.",
  },
  {
    id: "ai-slop-gradient",
    severity: "warning",
    pattern:
      /\bfrom-(?:purple|indigo|fuchsia|violet)-\d+[^"']*\bto-(?:pink|purple|indigo|cyan)-\d+/,
    message: "Generic purple/indigo AI gradient detected; use project brand tokens instead.",
  },
  {
    id: "ai-placeholder-cast",
    severity: "warning",
    pattern: /\b(?:Lorem ipsum|Acme Corp|Elara|Kestrel|Halcyon|Okafor)\b/i,
    message: "Generic placeholder copy detected; use domain-authentic fixture data.",
  },
];

export function lintUiSources(
  files: ReadonlyArray<{ readonly file?: string; readonly content: string }>,
): StudioLintReport {
  const issues: Array<StudioLintIssue> = [];
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;

  for (const entry of files) {
    const lines = entry.content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      for (const rule of LINT_RULES) {
        if (!rule.pattern.test(line)) continue;
        if (rule.guard && !rule.guard(line, entry.content)) continue;
        issues.push({
          rule: rule.id,
          severity: rule.severity,
          message: rule.message,
          ...(entry.file !== undefined ? { file: entry.file } : {}),
          line: idx + 1,
          snippet: line.trim().slice(0, 140),
        });
        if (rule.severity === "error") errorCount += 1;
        else if (rule.severity === "warning") warningCount += 1;
        else infoCount += 1;
      }
    }
  }

  return {
    errorCount,
    warningCount,
    infoCount,
    scannedFiles: files.length,
    issues: issues.slice(0, 100),
  };
}

/** Realistic adversarial Break-UI stress fixture pack injected as a 1-click state in UI Studio. */
export const BREAK_UI_FIXTURE_PACK = {
  mode: "break-ui",
  user: {
    name: "Aleksandra Wiśniewska-Kowalczyk",
    shortName: "Đặng Thị Ngọc Hân",
    suffixName: "Christopher Alexander Montgomery III",
    handle: "👩🏽‍💻 Priya",
    email: "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
    rtlName: "محمد بن عبد الله المنصور",
  },
  copy: {
    germanCompound: "Benachrichtigungseinstellungen",
    longPath:
      "/srv/deployments/us-east-1/production/tenants/northwind-hoa-2026/invoices/2026-12/INV-2026-000948271-FINAL.pdf",
    longTitle:
      "Emergency Roof & HVAC Preventative Maintenance Inspection, Building C North Wing (Phase 3 Revised)",
    emptyMessage: "",
  },
  numbers: {
    zero: 0,
    one: 1,
    largeCount: 1_482_910,
    currencyLarge: "$1,234,567.89",
    floatEdge: "0.30000000000000004",
    negativeBalance: "-$98,420.50",
  },
  dates: {
    epoch: "1970-01-01T00:00:00Z",
    farFuture: "2099-12-31T23:59:59Z",
  },
  media: {
    ultraWide:
      "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='4000' height='200'><rect width='4000' height='200' fill='%23d9531e'/></svg>",
    ultraTall:
      "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='200' height='4000'><rect width='200' height='4000' fill='%232563eb'/></svg>",
    brokenUrl: "https://invalid.example.invalid/404.png",
  },
} as const;
