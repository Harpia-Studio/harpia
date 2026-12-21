import { terminalNumber } from "@harpia/shared/terminalLabels";
import type { RightPanelSurface } from "../rightPanelStore";

export type ProjectScriptTerminalLocation = "panel" | "drawer";

/**
 * Prefer the right panel when the bottom drawer is closed or a right-panel terminal is already
 * active; keep targeting the bottom drawer when the user explicitly has it open.
 */
export function selectProjectScriptTerminalLocation(input: {
  readonly drawerOpen: boolean;
  readonly activeRightPanelSurfaceKind: RightPanelSurface["kind"] | null;
}): ProjectScriptTerminalLocation {
  if (input.activeRightPanelSurfaceKind === "terminal" || !input.drawerOpen) {
    return "panel";
  }
  return "drawer";
}

/**
 * Project actions reuse only an idle drawer terminal (the active one first). Right-panel ids are
 * excluded: one PTY would render in both surfaces. Setup and settle script shells are excluded:
 * their environment differs, so reopening one restarts it and clears the script's output.
 */
export function findReusableProjectScriptTerminal(input: {
  readonly drawerTerminalIds: ReadonlyArray<string>;
  readonly activeTerminalId: string;
  readonly panelTerminalIds: ReadonlySet<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  /** A pending close would end the script's shell once the reopen runs. */
  readonly closingTerminalIds: ReadonlyArray<string>;
}): string | null {
  const idleDrawerTerminalIds = input.drawerTerminalIds.filter(
    (terminalId) =>
      terminalNumber(terminalId) !== undefined &&
      !input.panelTerminalIds.has(terminalId) &&
      !input.runningTerminalIds.includes(terminalId) &&
      !input.closingTerminalIds.includes(terminalId),
  );
  if (idleDrawerTerminalIds.includes(input.activeTerminalId)) return input.activeTerminalId;
  return idleDrawerTerminalIds[0] ?? null;
}

/**
 * Find an idle terminal already hosted in the right panel (active surface and active split first).
 * Setup and settle script shells are excluded for the same reason as drawer terminals.
 */
export function findReusableRightPanelTerminal(input: {
  readonly surfaces: ReadonlyArray<RightPanelSurface>;
  readonly activeSurfaceId: string | null;
  readonly runningTerminalIds: ReadonlyArray<string>;
  readonly closingTerminalIds: ReadonlyArray<string>;
}): { readonly surfaceId: string; readonly terminalId: string } | null {
  const isReusable = (terminalId: string) =>
    terminalNumber(terminalId) !== undefined &&
    !input.runningTerminalIds.includes(terminalId) &&
    !input.closingTerminalIds.includes(terminalId);

  const terminalSurfaces = input.surfaces.filter(
    (surface): surface is Extract<RightPanelSurface, { kind: "terminal" }> =>
      surface.kind === "terminal",
  );
  const orderedSurfaces = [
    ...terminalSurfaces.filter((surface) => surface.id === input.activeSurfaceId),
    ...terminalSurfaces.filter((surface) => surface.id !== input.activeSurfaceId),
  ];

  for (const surface of orderedSurfaces) {
    if (isReusable(surface.activeTerminalId)) {
      return { surfaceId: surface.id, terminalId: surface.activeTerminalId };
    }
    const idleTerminalId = surface.terminalIds.find(isReusable);
    if (idleTerminalId !== undefined) {
      return { surfaceId: surface.id, terminalId: idleTerminalId };
    }
  }

  return null;
}
