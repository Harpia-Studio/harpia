import type { Element, Properties, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeAgentEmbedSrc,
  parseAntigravityCustomizationHref,
  parseAntigravitySidecarHref,
  rehypeNormalizeLocalFileLinks,
  rehypePreserveImageSourceMeta,
  sanitizeChatHast,
} from "./markdownHast.ts";

function makeElement(tagName: string, properties: Properties, text?: string): Root {
  return {
    type: "root",
    children: [
      {
        type: "element",
        tagName,
        properties,
        children: text ? [{ type: "text", value: text }] : [],
      },
    ],
  };
}

function firstElement(tree: Root): Element | undefined {
  const first = tree.children[0];
  return first?.type === "element" ? first : undefined;
}

describe("CHAT_MARKDOWN_SANITIZE_SCHEMA Antigravity extensions", () => {
  it("preserves safe <agent-embed> attributes and strips event handlers and unsafe protocols", () => {
    const safe = sanitizeChatHast(
      makeElement("agent-embed", {
        src: "file:///workspace/report.html",
        title: "Coverage Report",
        height: "420",
        onerror: "alert(1)",
        onclick: "alert(2)",
        style: "position:fixed",
      }),
    );
    const safeEl = firstElement(safe);
    expect(safeEl?.tagName).toBe("agent-embed");
    expect(safeEl?.properties).toEqual({
      src: "file:///workspace/report.html",
      title: "Coverage Report",
      height: "420",
    });

    for (const badSrc of [
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      const sanitized = sanitizeChatHast(makeElement("agent-embed", { src: badSrc, title: "Bad" }));
      const el = firstElement(sanitized);
      expect(el?.tagName).toBe("agent-embed");
      expect(el?.properties?.src).toBeUndefined();
    }

    const uppercaseTree = makeElement("agent-embed", {
      src: "FILE:///tmp/chart.html",
      title: "Chart",
    });
    rehypePreserveImageSourceMeta()(uppercaseTree);
    const uppercaseEl = firstElement(sanitizeChatHast(uppercaseTree));
    expect(uppercaseEl?.tagName).toBe("agent-embed");
    expect(uppercaseEl?.properties).toEqual({
      src: "file:///tmp/chart.html",
      title: "Chart",
    });
  });

  it("preserves safe <plugin-card> attributes and strips unsafe attributes", () => {
    const sanitized = sanitizeChatHast(
      makeElement("plugin-card", {
        catalogId: "antigravity.mcp-browser",
        "catalog-id": "antigravity.mcp-browser",
        name: "Browser Plugin",
        description: "Controls headless Chrome",
        status: "installed",
        onerror: "alert(1)",
        onclick: "evil()",
      }),
    );
    const el = firstElement(sanitized);
    expect(el?.tagName).toBe("plugin-card");
    expect(el?.properties).toEqual({
      catalogId: "antigravity.mcp-browser",
      "catalog-id": "antigravity.mcp-browser",
      // defaultSchema clobber-prefixes `name` with `user-content-` to prevent DOM clobbering.
      name: "user-content-Browser Plugin",
      description: "Controls headless Chrome",
      status: "installed",
    });
  });

  it("preserves customization:// and sidecar:// hrefs while blocking XSS schemes", () => {
    const normalize = rehypeNormalizeLocalFileLinks();

    const customizationTree = makeElement(
      "a",
      { href: "CUSTOMIZATION:///home/user/.agents/skills" },
      "Skills",
    );
    normalize(customizationTree);
    const customizationEl = firstElement(sanitizeChatHast(customizationTree));
    expect(customizationEl?.properties?.href).toBe("customization:///home/user/.agents/skills");

    const sidecarTree = makeElement("a", { href: "SIDECAR://dashboard" }, "Automations");
    normalize(sidecarTree);
    const sidecarEl = firstElement(sanitizeChatHast(sidecarTree));
    expect(sidecarEl?.properties?.href).toBe("sidecar://dashboard");

    for (const badHref of [
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      const badTree = makeElement("a", { href: badHref }, "Click");
      normalize(badTree);
      const badEl = firstElement(sanitizeChatHast(badTree));
      expect(badEl?.properties?.href).toBeUndefined();
    }
  });
});

describe("parseAntigravityCustomizationHref", () => {
  it("parses valid customization:// URLs and rejects invalid ones", () => {
    expect(parseAntigravityCustomizationHref("customization://skills/my-skill")).toEqual({
      path: "skills/my-skill",
    });
    expect(
      parseAntigravityCustomizationHref("CUSTOMIZATION:///Users/dev/.agents/my%20skill"),
    ).toEqual({
      path: "/Users/dev/.agents/my skill",
    });
    expect(parseAntigravityCustomizationHref("customization://")).toBeNull();
    expect(parseAntigravityCustomizationHref("customization://   ")).toBeNull();
    expect(parseAntigravityCustomizationHref("https://example.com")).toBeNull();
    expect(parseAntigravityCustomizationHref("customization://bad\u0000path")).toBeNull();
  });
});

describe("parseAntigravitySidecarHref", () => {
  it("parses valid sidecar:// URLs and rejects invalid ones", () => {
    expect(parseAntigravitySidecarHref("sidecar://dashboard")).toEqual({ target: "dashboard" });
    expect(parseAntigravitySidecarHref("SIDECAR://dashboard/")).toEqual({ target: "dashboard" });
    expect(parseAntigravitySidecarHref("sidecar://automations/nightly")).toEqual({
      target: "automations/nightly",
    });
    expect(parseAntigravitySidecarHref("sidecar://")).toBeNull();
    expect(parseAntigravitySidecarHref("sidecar:///")).toBeNull();
    expect(parseAntigravitySidecarHref("http://dashboard")).toBeNull();
    expect(parseAntigravitySidecarHref("sidecar://bad\u0007target")).toBeNull();
  });
});

describe("normalizeAgentEmbedSrc", () => {
  it("accepts local file:/// and relative .html/.htm paths", () => {
    expect(normalizeAgentEmbedSrc("file:///tmp/report.html")).toEqual({
      kind: "local-html",
      path: "/tmp/report.html",
    });
    expect(normalizeAgentEmbedSrc("file://localhost/tmp/preview.htm")).toEqual({
      kind: "local-html",
      path: "/tmp/preview.htm",
    });
    expect(normalizeAgentEmbedSrc("./reports/summary.html")).toEqual({
      kind: "local-html",
      path: "reports/summary.html",
    });
    expect(normalizeAgentEmbedSrc("reports/chart.html?v=1#top")).toEqual({
      kind: "local-html",
      path: "reports/chart.html",
    });
  });

  it("marks non-HTML local paths as unsupported", () => {
    expect(normalizeAgentEmbedSrc("file:///tmp/diagram.png")).toEqual({
      kind: "unsupported",
      raw: "file:///tmp/diagram.png",
    });
    expect(normalizeAgentEmbedSrc("docs/spec.pdf")).toEqual({
      kind: "unsupported",
      raw: "docs/spec.pdf",
    });
  });

  it("rejects remote schemes, XSS schemes, and parent directory traversal", () => {
    for (const rejected of [
      "",
      "   ",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://example.com/page.html",
      "https://example.com/page.html",
      "//example.com/page.html",
      "file://evil.example/page.html",
      "../secret.html",
      "reports/../../secret.html",
      "reports/%2e%2e/secret.html",
      "file:///workspace/sub/../secret.html",
      "file:///workspace/%2e%2e/secret.html",
      "report.html\u0000.png",
    ]) {
      expect(normalizeAgentEmbedSrc(rejected), `expected ${rejected} to be rejected`).toBeNull();
    }
  });
});
