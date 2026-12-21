import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface } from "../rightPanelStore";
import {
  findReusableProjectScriptTerminal,
  findReusableRightPanelTerminal,
  selectProjectScriptTerminalLocation,
} from "./projectScriptTerminal";

describe("selectProjectScriptTerminalLocation", () => {
  it.each([
    {
      name: "targets the right panel when the bottom drawer is closed and no surface is active",
      drawerOpen: false,
      activeRightPanelSurfaceKind: null,
      expected: "panel",
    },
    {
      name: "targets the right panel when the bottom drawer is closed and another surface is active",
      drawerOpen: false,
      activeRightPanelSurfaceKind: "diff" as const,
      expected: "panel",
    },
    {
      name: "targets the right panel when a right-panel terminal is active even if the drawer is open",
      drawerOpen: true,
      activeRightPanelSurfaceKind: "terminal" as const,
      expected: "panel",
    },
    {
      name: "targets the bottom drawer when the drawer is open and the right panel is not on a terminal",
      drawerOpen: true,
      activeRightPanelSurfaceKind: "diff" as const,
      expected: "drawer",
    },
    {
      name: "targets the bottom drawer when the drawer is open and the right panel is closed",
      drawerOpen: true,
      activeRightPanelSurfaceKind: null,
      expected: "drawer",
    },
  ])("$name", ({ drawerOpen, activeRightPanelSurfaceKind, expected }) => {
    expect(selectProjectScriptTerminalLocation({ drawerOpen, activeRightPanelSurfaceKind })).toBe(
      expected,
    );
  });
});

describe("findReusableRightPanelTerminal", () => {
  const terminalSurface = (
    id: string,
    terminalIds: string[],
    activeTerminalId: string,
  ): Extract<RightPanelSurface, { kind: "terminal" }> => ({
    id: `terminal:${id}`,
    kind: "terminal",
    resourceId: id,
    terminalIds,
    activeTerminalId,
  });

  it("prefers the active terminal inside the active right-panel terminal surface", () => {
    const surfaces: RightPanelSurface[] = [
      terminalSurface("term-1", ["term-1"], "term-1"),
      terminalSurface("term-2", ["term-2", "term-3"], "term-3"),
    ];
    expect(
      findReusableRightPanelTerminal({
        surfaces,
        activeSurfaceId: "terminal:term-2",
        runningTerminalIds: [],
        closingTerminalIds: [],
      }),
    ).toEqual({ surfaceId: "terminal:term-2", terminalId: "term-3" });
  });

  it("falls back to an idle split terminal in the active surface when the active split is busy", () => {
    const surfaces: RightPanelSurface[] = [
      terminalSurface("term-1", ["term-1", "term-2"], "term-1"),
    ];
    expect(
      findReusableRightPanelTerminal({
        surfaces,
        activeSurfaceId: "terminal:term-1",
        runningTerminalIds: ["term-1"],
        closingTerminalIds: [],
      }),
    ).toEqual({ surfaceId: "terminal:term-1", terminalId: "term-2" });
  });

  it("reuses an idle terminal from another panel surface when another tab like diff is active", () => {
    const surfaces: RightPanelSurface[] = [
      { id: "diff", kind: "diff" },
      terminalSurface("term-1", ["term-1"], "term-1"),
    ];
    expect(
      findReusableRightPanelTerminal({
        surfaces,
        activeSurfaceId: "diff",
        runningTerminalIds: [],
        closingTerminalIds: [],
      }),
    ).toEqual({ surfaceId: "terminal:term-1", terminalId: "term-1" });
  });

  it("returns null when all panel terminals are busy or closing", () => {
    const surfaces: RightPanelSurface[] = [
      terminalSurface("term-1", ["term-1", "term-2"], "term-1"),
    ];
    expect(
      findReusableRightPanelTerminal({
        surfaces,
        activeSurfaceId: "terminal:term-1",
        runningTerminalIds: ["term-1"],
        closingTerminalIds: ["term-2"],
      }),
    ).toBeNull();
  });
});

describe("findReusableProjectScriptTerminal", () => {
  it.each([
    {
      name: "never reuses a right-panel terminal, even when stale in drawer state",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: ["term-1"],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "reuses the active idle drawer terminal",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-2",
    },
    {
      name: "falls back to another idle drawer terminal when the active one is busy",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: "term-2",
    },
    {
      name: "finds nothing when every drawer terminal is busy",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: null,
    },
    {
      name: "skips an idle terminal whose close is still pending",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: [],
      closingTerminalIds: ["term-1"],
      expected: null,
    },
    {
      name: "leaves a finished worktree setup shell alone: reopening it restarts the shell and clears its output",
      drawerTerminalIds: ["setup-prepare-demo"],
      activeTerminalId: "setup-prepare-demo",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "leaves a settle script's shell alone",
      drawerTerminalIds: ["settle-cleanup-1a2b3c4d", "term-2"],
      activeTerminalId: "settle-cleanup-1a2b3c4d",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-2",
    },
  ])("$name", ({ panelTerminalIds, closingTerminalIds = [], expected, ...input }) => {
    expect(
      findReusableProjectScriptTerminal({
        ...input,
        panelTerminalIds: new Set(panelTerminalIds),
        closingTerminalIds,
      }),
    ).toBe(expected);
  });
});
