import { STATIC_KEYBINDING_COMMANDS, type KeybindingCommand } from "@harpia/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@harpia/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveShortcutCommand } from "../../keybindings";
import {
  METRIC_OPTIONS,
  TELEMETRY_TAB_OPTIONS,
  USAGE_TAB_COMMAND_TARGETS,
  WINDOW_OPTIONS,
  isUsageShortcutBlockedTarget,
  resolveUsageShortcut,
  resolveUsageTabForCommand,
} from "./usageShortcuts";

function makeKeyEvent(
  key: string,
  overrides: {
    readonly code?: string;
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly shiftKey?: boolean;
    readonly altKey?: boolean;
    readonly target?: EventTarget | null;
  } = {},
) {
  return {
    key,
    ...(overrides.code !== undefined ? { code: overrides.code } : {}),
    metaKey: overrides.metaKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    shiftKey: overrides.shiftKey ?? false,
    altKey: overrides.altKey ?? false,
    target: overrides.target ?? null,
  };
}

describe("usageShortcuts", () => {
  it("preserves existing usage.open, metric, and period shortcuts", () => {
    expect(
      resolveShortcutCommand(makeKeyEvent("u", { metaKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
      }),
    ).toBe("usage.open");
    expect(
      resolveShortcutCommand(makeKeyEvent("u", { ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux x86_64",
      }),
    ).toBe("usage.open");

    expect(resolveUsageShortcut(makeKeyEvent("c"), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      "usage.cost",
    );
    expect(resolveUsageShortcut(makeKeyEvent("t"), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      "usage.tokens",
    );
    expect(resolveUsageShortcut(makeKeyEvent("l"), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      "usage.limits",
    );

    expect(
      resolveUsageShortcut(
        makeKeyEvent("1", { ctrlKey: true, shiftKey: true, code: "Digit1" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "Linux x86_64" },
      ),
    ).toBe("usage.period.day");
    expect(
      resolveUsageShortcut(
        makeKeyEvent("2", { ctrlKey: true, shiftKey: true, code: "Digit2" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "Linux x86_64" },
      ),
    ).toBe("usage.period.week");
    expect(
      resolveUsageShortcut(
        makeKeyEvent("3", { ctrlKey: true, shiftKey: true, code: "Digit3" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "Linux x86_64" },
      ),
    ).toBe("usage.period.month");
    expect(
      resolveUsageShortcut(
        makeKeyEvent("4", { ctrlKey: true, shiftKey: true, code: "Digit4" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "Linux x86_64" },
      ),
    ).toBe("usage.period.quarter");

    expect(
      resolveUsageShortcut(
        makeKeyEvent("3", { metaKey: true, altKey: true, code: "Digit3" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel" },
      ),
    ).toBe("usage.period.month");
    expect(
      resolveUsageShortcut(
        makeKeyEvent("4", { metaKey: true, altKey: true, code: "Digit4" }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel" },
      ),
    ).toBe("usage.period.quarter");
  });

  it("resolves new telemetry tab shortcuts when the usage page is open", () => {
    expect(resolveUsageShortcut(makeKeyEvent("a"), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      "usage.actions",
    );
    expect(resolveUsageShortcut(makeKeyEvent("s"), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      "usage.sessions",
    );
    expect(resolveUsageShortcut(makeKeyEvent("e"), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(
      "usage.scopes",
    );

    // Telemetry bare-key shortcuts do not fire outside the usage page.
    expect(
      resolveShortcutCommand(makeKeyEvent("a"), DEFAULT_RESOLVED_KEYBINDINGS, {
        context: { usagePageOpen: false },
      }),
    ).toBeNull();
    expect(
      resolveShortcutCommand(makeKeyEvent("s"), DEFAULT_RESOLVED_KEYBINDINGS, {
        context: { usagePageOpen: false },
      }),
    ).toBeNull();
    expect(
      resolveShortcutCommand(makeKeyEvent("e"), DEFAULT_RESOLVED_KEYBINDINGS, {
        context: { usagePageOpen: false },
      }),
    ).toBeNull();

    // Telemetry bare-key shortcuts do not fire while typing in an editable element.
    expect(
      resolveShortcutCommand(makeKeyEvent("a"), DEFAULT_RESOLVED_KEYBINDINGS, {
        context: { usagePageOpen: true, editableFocus: true },
      }),
    ).toBeNull();
  });

  it("supports custom keybindings for usage.analyst and telemetry tab commands", () => {
    const custom = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+shift+h", command: "usage.analyst", when: "!terminalFocus" },
      ]),
    );
    expect(
      resolveShortcutCommand(makeKeyEvent("h", { metaKey: true, shiftKey: true }), custom, {
        platform: "MacIntel",
        context: { terminalFocus: false },
      }),
    ).toBe("usage.analyst");
    expect(resolveUsageTabForCommand("usage.analyst")).toBe("scopes");
  });

  it("maps every usage tab command to its target tab and returns null for non-tab commands", () => {
    expect(resolveUsageTabForCommand("usage.cost")).toBe("overview");
    expect(resolveUsageTabForCommand("usage.tokens")).toBe("overview");
    expect(resolveUsageTabForCommand("usage.limits")).toBe("limits");
    expect(resolveUsageTabForCommand("usage.actions")).toBe("actions");
    expect(resolveUsageTabForCommand("usage.sessions")).toBe("sessions");
    expect(resolveUsageTabForCommand("usage.scopes")).toBe("scopes");
    expect(resolveUsageTabForCommand("usage.analyst")).toBe("scopes");

    expect(resolveUsageTabForCommand("usage.open")).toBeNull();
    expect(resolveUsageTabForCommand("usage.period.day")).toBeNull();
    expect(resolveUsageTabForCommand("sidebar.toggle")).toBeNull();
    expect(resolveUsageTabForCommand(null)).toBeNull();
    expect(resolveUsageTabForCommand(undefined)).toBeNull();
  });

  it("registers all usage options against valid unique static keybinding commands", () => {
    const staticCommands = new Set<KeybindingCommand>(STATIC_KEYBINDING_COMMANDS);
    const optionCommands = [
      ...METRIC_OPTIONS.map((option) => option.command),
      ...TELEMETRY_TAB_OPTIONS.map((option) => option.command),
      ...WINDOW_OPTIONS.map((option) => option.command),
    ];

    expect(new Set(optionCommands).size).toBe(optionCommands.length);
    for (const command of optionCommands) {
      expect(staticCommands.has(command)).toBe(true);
    }
    for (const command of Object.keys(USAGE_TAB_COMMAND_TARGETS) as KeybindingCommand[]) {
      expect(staticCommands.has(command)).toBe(true);
    }
  });

  it("blocks usage shortcuts for editable elements and nested dialogs but allows app modals", () => {
    expect(isUsageShortcutBlockedTarget(null)).toBe(false);

    class FakeHtmlElement {
      readonly tagName: string;
      readonly isContentEditable: boolean;
      private readonly blockedByClosest: boolean;

      constructor(options: {
        readonly tagName: string;
        readonly isContentEditable?: boolean;
        readonly blockedByClosest?: boolean;
      }) {
        this.tagName = options.tagName;
        this.isContentEditable = options.isContentEditable ?? false;
        this.blockedByClosest = options.blockedByClosest ?? false;
      }

      closest(_selector: string) {
        return this.blockedByClosest ? this : null;
      }
    }

    vi.stubGlobal("HTMLElement", FakeHtmlElement);
    try {
      const input = new FakeHtmlElement({ tagName: "INPUT" }) as unknown as EventTarget;
      const textarea = new FakeHtmlElement({ tagName: "TEXTAREA" }) as unknown as EventTarget;
      const select = new FakeHtmlElement({ tagName: "SELECT" }) as unknown as EventTarget;
      const editable = new FakeHtmlElement({
        tagName: "DIV",
        isContentEditable: true,
      }) as unknown as EventTarget;
      const nestedDialogChild = new FakeHtmlElement({
        tagName: "BUTTON",
        blockedByClosest: true,
      }) as unknown as EventTarget;
      const appModalChild = new FakeHtmlElement({
        tagName: "BUTTON",
        blockedByClosest: false,
      }) as unknown as EventTarget;

      expect(isUsageShortcutBlockedTarget(input)).toBe(true);
      expect(isUsageShortcutBlockedTarget(textarea)).toBe(true);
      expect(isUsageShortcutBlockedTarget(select)).toBe(true);
      expect(isUsageShortcutBlockedTarget(editable)).toBe(true);
      expect(isUsageShortcutBlockedTarget(nestedDialogChild)).toBe(true);
      expect(isUsageShortcutBlockedTarget(appModalChild)).toBe(false);

      expect(
        resolveUsageShortcut(makeKeyEvent("a", { target: input }), DEFAULT_RESOLVED_KEYBINDINGS),
      ).toBeNull();
      expect(
        resolveUsageShortcut(
          makeKeyEvent("a", { target: appModalChild }),
          DEFAULT_RESOLVED_KEYBINDINGS,
        ),
      ).toBe("usage.actions");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
