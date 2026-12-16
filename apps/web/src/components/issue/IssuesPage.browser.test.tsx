import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  ProjectId,
  type IssueListInput,
  type IssueListResult,
  type IssueTrackerConnectionList,
} from "@harpia/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@harpia/shared/keybindings";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  detailReads: [] as Array<string>,
  search: null as Record<string, string> | null,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);
const trackerConnections = Atom.make<
  ReadonlyArray<readonly [EnvironmentId, IssueTrackerConnectionList]>
>([]);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
vi.mock(import("~/state/issueTrackers"), async (original) => ({
  ...(await original()),
  useIssueTrackerConnections: () => useAtomValue(trackerConnections),
}));
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: ((target: Parameters<typeof actual.issueEnvironment.detail>[0]) => {
        state.detailReads.push(JSON.stringify(target));
        return actual.issueEnvironment.detail(target);
      }) as never,
    },
    useIssueList: () => ({
      answers: useAtomValue(answers),
      readAnswers: () => state.registry.get(answers),
      isPending: false,
      error: null,
      refresh: () => {},
      reload: () => {},
      retry: () => {},
    }),
    useIssueFilterCandidates: () => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      error: null,
      isPending: false,
      truncated: false,
      assigneeSearch: [],
    }),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.detailReads = [];
  state.search = null;
  const registry = AtomRegistry.make();
  state.registry = registry;
  registry.set(trackerConnections, []);
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

describe("IssuesPage selection", () => {
  it("hides the issue panel when Back clears the selection and reopens it on Forward", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const listOnly = { who: "all", status: "open" };
    state.search = listOnly;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    const panelOpen = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
        .isOpen;

    await act(() => (row.element() as HTMLButtonElement).click());
    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const tabs = panelSurfaces();

    state.search = listOnly;
    await screen.rerender(ui());
    await expect.element(row).not.toHaveAttribute("aria-current");
    expect(panelOpen()).toBe(false);
    expect(panelSurfaces()).toEqual(tabs);

    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(panelOpen()).toBe(true);
  });

  it("copies the open issue link on Cmd/Ctrl+Shift+C with feedback", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    await act(() => (row.element() as HTMLButtonElement).click());

    await act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(writeText).toHaveBeenCalledWith("https://github.com/owner/repo/issues/7");
  });

  it("shows a workspace switcher when multiple Linear workspaces are connected and filters to the chosen one", async () => {
    using setupState = setup();
    const linear = IssueTrackerKind.make("linear");
    const secondId = IssueTrackerAccountId.make("harpia-acc");
    setupState.registry.set(trackerConnections, [
      [
        environmentId,
        {
          trackers: [
            {
              tracker: linear,
              displayName: "Linear",
              host: "linear.app",
              scopeNoun: "team",
              credential: { label: "Personal API key", helpUrl: null },
              connected: true,
              account: "jpster",
              detail: null,
              workspace: "bidchex",
              scopes: [{ key: "BID", name: "BidChex" }],
            },
          ],
          accounts: [
            {
              tracker: linear,
              accountId: secondId,
              displayName: "Linear",
              host: "linear.app",
              scopeNoun: "team",
              credential: { label: "Personal API key", helpUrl: null },
              connected: true,
              account: "joao",
              detail: null,
              workspace: "harpia-ade",
              scopes: [{ key: "HAR", name: "Harpia" }],
            },
          ],
          bindings: { [ProjectId.make("p1")]: { tracker: linear, scope: "BID" } },
          accountBindings: {
            [ProjectId.make("p2")]: { tracker: linear, accountId: secondId, scope: "HAR" },
          },
        },
      ],
    ]);
    setupState.registry.set(answers, [
      [
        environmentId,
        {
          viewers: {},
          trackers: [
            {
              tracker: linear,
              host: "linear.app",
              projectCount: 2,
              configured: true,
              capabilities: null,
              detail: null,
            },
          ],
          errors: [],
          entries: [
            {
              tracker: linear,
              host: "linear.app",
              scope: "BID",
              key: "BID-1",
              displayKey: "BID-1",
              title: "BidChex issue",
              url: "https://linear.app/bidchex/issue/BID-1",
              projectId: ProjectId.make("p1"),
              projectTitle: "bidchex",
              state: { category: "open", name: "Todo", type: "unstarted" },
              createdAt: "2026-10-01T00:00:00.000Z",
              updatedAt: "2026-10-01T00:00:00.000Z",
              closedAt: null,
              author: null,
              assignees: [],
              labels: [],
              commentCount: 0,
            },
            {
              tracker: linear,
              host: "linear.app",
              accountId: secondId,
              scope: "HAR",
              key: "HAR-1",
              displayKey: "HAR-1",
              title: "Harpia issue",
              url: "https://linear.app/harpia-ade/issue/HAR-1",
              projectId: ProjectId.make("p2"),
              projectTitle: "harpia",
              state: { category: "open", name: "Todo", type: "unstarted" },
              createdAt: "2026-10-01T00:00:00.000Z",
              updatedAt: "2026-10-01T00:00:00.000Z",
              closedAt: null,
              author: null,
              assignees: [],
              labels: [],
              commentCount: 0,
            },
          ],
          nextCursors: {},
        },
      ],
    ]);
    state.search = { who: "all", status: "open" };
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());

    // Header workspace switcher appears and lists both workspaces.
    const switcher = screen.getByRole("button", { name: "Switch workspace" });
    await expect.element(switcher).toHaveTextContent("All workspaces");
    await expect.element(screen.getByText("BidChex issue")).toBeVisible();
    await expect.element(screen.getByText("Harpia issue")).toBeVisible();

    await act(() => (switcher.element() as HTMLButtonElement).click());
    const harpiaOption = page.getByRole("menuitemradio", { name: /harpia-ade/ });
    await act(() => (harpiaOption.element() as HTMLElement).click());

    expect(state.navigate).toHaveBeenCalledWith({
      search: expect.objectContaining({ host: "linear.app", account: "harpia-acc" }),
    });

    // When narrowed to `harpia-ade`, only its issue is shown and switcher shows its name.
    state.search = { who: "all", status: "open", host: "linear.app", account: "harpia-acc" };
    await screen.rerender(ui());
    await expect.element(switcher).toHaveTextContent("harpia-ade");
    await expect.element(screen.getByText("Harpia issue")).toBeVisible();
    expect(screen.getByText("BidChex issue").query()).toBeNull();
  });
});
