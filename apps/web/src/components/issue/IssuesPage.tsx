import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  applyIssueContinuations,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueMoreFailureForHost,
  issueFilterScopes,
  issueTrackerKey,
  createIssuePageRereader,
  type HeldIssuePage,
} from "@harpia/client-runtime/issue-list";
import { issueTrackerDetailText } from "@harpia/client-runtime/state/issue-trackers";
import { issueEntryKey } from "@harpia/client-runtime/state/issues";
import type {
  EnvironmentId,
  IssueInvolvement,
  IssueListCursors,
  IssueListInput,
  IssueListSort,
  IssueListState,
  IssuePriority,
  IssueTrackerKind,
  IssueTrackerSummary,
  ProjectId,
} from "@harpia/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowDownUpIcon,
  AtSignIcon,
  CalendarArrowDownIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  ClockIcon,
  KanbanIcon,
  LayersIcon,
  ListIcon,
  PenLineIcon,
  Plug2Icon,
  PlusIcon,
  SlidersHorizontalIcon,
  UserCheckIcon,
  UsersIcon,
} from "lucide-react";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import {
  Fragment,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { IssueDetailPanel } from "~/components/issue/IssueDetailPanel";
import { IssueRow, type IssueRowTarget } from "~/components/issue/IssueRow";
import { TaskBoard, type BoardSortMode } from "~/components/issue/board/TaskBoard";
import type { BoardIssueItem } from "~/components/issue/board/TaskBoardCard";
import type { ScopedIssueScope } from "~/components/issue/board/TaskBoardQuickAdd";
import { TaskCreateModal } from "~/components/issue/board/TaskCreateModal";
import {
  PRIORITY_ORDER,
  priorityLabel,
  stageToLinearStateType,
  TaskPriorityIcon,
  type TaskBoardStage,
} from "~/components/issue/TaskVisuals";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import {
  issuePanelReference,
  useIssueIntentPrefetch,
} from "~/components/issue/useIssueIntentPrefetch";
import {
  issueListPreferences,
  writeIssueListPreferences,
  type IssueListPreferences,
} from "~/components/issue/issueListPreferences";
import { IssueGlyph, issueTrackerPresentation } from "~/components/issue/issuePresentation";
import { PullRequestDetailPanel } from "~/components/pullRequest/PullRequestDetailPanel";
import { PullRequestMarkdownPanelContext } from "~/components/pullRequest/PullRequestMarkdown";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import {
  PullRequestFilterOptionIcon,
  pullRequestProjectKey,
  PullRequestSearchInput,
  type PullRequestFilterOption,
} from "~/components/pullRequest/PullRequestListFilters";
import { m, type MessageResolver, type Unresolved } from "~/i18n/messages";
import { resolveFilterOptions } from "../pullRequest/pullRequestListOptions";
import { IssueFiltersMenu } from "./IssueListFilterPickers";
import {
  accountParamFor,
  connectedTrackerWorkspaces,
  decodeTrackerFilterValue,
  encodeTrackerFilterValue,
  issueFilterProjects,
  issueListTargets,
  issueProjectKeys,
  multiAccountTrackerWorkspaces,
  resolveAccountFilter,
  type ConnectedTrackerWorkspace,
} from "./issuesSearch.logic";
import { ISSUE_SAVED_VIEWS } from "./issueSavedViews";
import { SavedViewsMenu } from "~/components/SavedViewsMenu";
import { PullRequestCompactFilterMenu } from "../pullRequest/PullRequestCompactFilterMenu";
import { PullRequestsUnavailableState } from "~/components/pullRequest/PullRequestsUnavailableState";
import { RightPanelTabs, type RightPanelTabsHandle } from "~/components/RightPanelTabs";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { PanelLayoutControls } from "~/components/chat/PanelLayoutControls";
import { Button } from "~/components/ui/button";
import { Separator } from "~/components/ui/separator";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { useActiveCopyReferenceReader } from "~/hooks/useActiveCopyReferenceTarget";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { copyActiveReference } from "~/lib/copyThreadReference";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import { isRightPanelShortcutBlockedByContextMenu } from "~/shortcuts/rightPanelShortcuts";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { usePanelAnimationSettings, usePanelPresence } from "~/panelAnimations";
import {
  ISSUES_PANEL_REF,
  selectActiveRightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type PullRequestSurface,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { squashAtomCommandFailure } from "@harpia/client-runtime/state/runtime";
import { useProjects } from "~/state/entities";
import { useEnvironments, useIssuesSupported } from "~/state/environments";
import { issueEnvironment, refreshIssueLists, useIssueList } from "~/state/issues";
import { useIssueTrackerConnections } from "~/state/issueTrackers";
import { useDebouncedValue } from "~/state/queries";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "~/components/chat/composerFocusRedirect";

export interface IssuesSearch extends IssueListPreferences {
  readonly selectedEnvironmentId?: EnvironmentId | undefined;
  readonly selectedProjectId?: ProjectId | undefined;
  /** Part of the panel tab's identity, so a link reopens the tab a row press opened. */
  readonly selectedHost?: string | undefined;
  readonly tracker?: string | undefined;
  readonly scope?: string | undefined;
  readonly key?: string | undefined;
}

const STATE_TABS = [
  { value: "open", label: msg({ context: "issue state" })`Open`, Icon: IssueGlyph.issue },
  { value: "closed", label: msg({ context: "issue state" })`Closed`, Icon: CircleCheckIcon },
  { value: "all", label: msg({ context: "issue filter" })`All`, Icon: LayersIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueListState>>>;

const INVOLVEMENT_TABS = [
  { value: "all", label: msg({ context: "issue filter" })`Everyone`, Icon: UsersIcon },
  { value: "assigned", label: msg("Assigned to me"), Icon: UserCheckIcon },
  { value: "authored", label: msg("Opened by me"), Icon: PenLineIcon },
  { value: "mentioned", label: msg("Mentioning me"), Icon: AtSignIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueInvolvement>>>;

const SORT_OPTIONS = [
  { value: "updated", label: msg("Recently updated"), Icon: ClockIcon },
  {
    value: "created",
    label: msg({ context: "sort order" })`Newest`,
    Icon: CalendarArrowDownIcon,
  },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueListSort>>>;

const PAGE_SIZE = 50;
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

function hostOptionsFor(
  trackers: ReadonlyArray<IssueTrackerSummary>,
  workspaces: ReadonlyArray<ConnectedTrackerWorkspace>,
  chosenHost: string | undefined,
  chosenAccount: string | undefined,
  resolve: MessageResolver,
) {
  const hosts = new Map<string, IssueTrackerSummary>();
  const ordered = [...trackers].sort((a, b) =>
    issueTrackerKey(a).localeCompare(issueTrackerKey(b)),
  );
  for (const tracker of ordered) {
    const existing = hosts.get(tracker.host);
    if (existing === undefined || (!existing.configured && tracker.configured))
      hosts.set(tracker.host, tracker);
  }
  const workspacesByHost = new Map<string, Array<ConnectedTrackerWorkspace>>();
  for (const ws of workspaces) {
    const key = ws.host.toLowerCase();
    const list = workspacesByHost.get(key) ?? [];
    list.push(ws);
    workspacesByHost.set(key, list);
  }

  const options: Array<PullRequestFilterOption<string>> = [
    { value: "", label: resolve(msg({ context: "issue filter" })`All`), Icon: Plug2Icon },
  ];
  const emittedHosts = new Set<string>();

  for (const tracker of hosts.values()) {
    const hostKey = tracker.host.toLowerCase();
    emittedHosts.add(hostKey);
    const accounts = workspacesByHost.get(hostKey);
    if (accounts !== undefined && accounts.length > 1) {
      for (const ws of accounts) {
        options.push({
          value: encodeTrackerFilterValue(ws.host, ws.accountParam),
          label: `${ws.displayName} · ${ws.label}`,
          Icon: issueTrackerPresentation(ws.tracker).Icon,
        });
      }
      continue;
    }
    const single = accounts?.[0];
    options.push({
      value: tracker.host,
      label: single?.workspace
        ? `${single.displayName} · ${single.workspace}`
        : hosts.size > 1 && issueTrackerPresentation(tracker.tracker).providerName === tracker.host
          ? tracker.host
          : `${issueTrackerPresentation(tracker.tracker).providerName} (${tracker.host})`,
      Icon: issueTrackerPresentation(tracker.tracker).Icon,
      ...(tracker.configured
        ? {}
        : {
            unavailable:
              tracker.detail === null
                ? resolve(msg("Unavailable"))
                : issueTrackerDetailText(tracker.detail, resolve),
          }),
    });
  }

  // Include multi-account standalone hosts even if no project is linked to them yet.
  for (const [hostKey, accounts] of workspacesByHost) {
    if (emittedHosts.has(hostKey) || accounts.length < 2) continue;
    for (const ws of accounts) {
      options.push({
        value: encodeTrackerFilterValue(ws.host, ws.accountParam),
        label: `${ws.displayName} · ${ws.label}`,
        Icon: issueTrackerPresentation(ws.tracker).Icon,
      });
    }
  }

  const chosenValue = encodeTrackerFilterValue(chosenHost, chosenAccount);
  if (chosenValue && !options.some((option) => option.value === chosenValue)) {
    options.splice(1, 0, {
      value: chosenValue,
      label: chosenAccount ? `${chosenHost} (${chosenAccount})` : (chosenHost ?? chosenValue),
      Icon: Plug2Icon,
    });
  }

  return options;
}

const VIEW_MODE_STORAGE_KEY = "harpia:issues-view-mode";

function omitKey<V>(record: Readonly<Record<string, V>>, key: string): Record<string, V> {
  const next: Record<string, V> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== key) next[k] = v;
  }
  return next;
}

function readInitialViewMode(): "board" | "list" {
  if (typeof window === "undefined") return "board";
  const saved = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
  return saved === "list" ? "list" : "board";
}

export function IssuesPage() {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate({ from: "/issues" });
  const search = useSearch({ from: "/_chat/issues" });
  const { environments } = useEnvironments();
  const projects = useProjects();
  const issuesSupported = useIssuesSupported();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  const [viewMode, setViewModeState] = useState<"board" | "list">(readInitialViewMode);
  const [boardSort, setBoardSort] = useState<BoardSortMode>("priority");
  const [showCanceled, setShowCanceled] = useState(false);
  const [priorityFilter, setPriorityFilter] = useState<ReadonlySet<IssuePriority>>(new Set());
  const [priorityMenuOpen, setPriorityMenuOpen] = useState(false);
  const [myTasksExpanded, setMyTasksExpanded] = useState(search.who !== "all");
  const [createModalStage, setCreateModalStage] = useState<TaskBoardStage | null>(null);
  const [optimisticStages, setOptimisticStages] = useState<
    Readonly<Record<string, TaskBoardStage>>
  >({});
  const [optimisticPriorities, setOptimisticPriorities] = useState<
    Readonly<Record<string, IssuePriority>>
  >({});

  const setViewMode = (mode: "board" | "list") => {
    setViewModeState(mode);
    if (typeof window !== "undefined") {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    }
  };

  const setStateCommand = useAtomCommand(issueEnvironment.setState);
  const updateIssueCommand = useAtomCommand(issueEnvironment.update);
  const createIssueCommand = useAtomCommand(issueEnvironment.create);

  const capableEnvironments = environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.issues === true,
  );
  const environmentLabels = new Map(environments.map((e) => [e.environmentId, e.label] as const));
  const filterProjects = issueFilterProjects(
    projects.filter((project) =>
      capableEnvironments.some((e) => e.environmentId === project.environmentId),
    ),
    environmentLabels,
  );
  const hiddenProjects = issueProjectKeys(search.hideProjects);

  const capableEnvironmentIds = capableEnvironments.map((e) => e.environmentId);
  const trackerConnections = useIssueTrackerConnections(capableEnvironmentIds);
  const workspaces = connectedTrackerWorkspaces(trackerConnections);
  const switcherWorkspaces = multiAccountTrackerWorkspaces(workspaces);
  const chosenAccountFilter = search.host ? resolveAccountFilter(search.account) : undefined;
  const activeWorkspace =
    search.host && search.account
      ? (switcherWorkspaces.find(
          (ws) =>
            ws.host.toLowerCase() === search.host!.toLowerCase() &&
            ws.accountParam === search.account,
        ) ?? null)
      : null;

  const debouncedQuery = useDebouncedValue(search.q ?? "", 300);
  const listInput: IssueListInput = {
    state: viewMode === "board" ? "all" : search.status,
    involvement: search.who,
    limit: PAGE_SIZE,
    ...(search.host ? { host: search.host } : {}),
    ...(chosenAccountFilter !== undefined ? { accountId: chosenAccountFilter } : {}),
    ...(debouncedQuery ? { query: debouncedQuery } : {}),
    ...(search.label?.length ? { labels: search.label } : {}),
    ...(search.assignee ? { assignee: search.assignee } : {}),
    ...(search.order ? { sort: search.order } : {}),
  };
  const everyProjectHidden =
    filterProjects.length > 0 &&
    filterProjects.every((project) => hiddenProjects.has(pullRequestProjectKey(project)));
  const targets = everyProjectHidden
    ? []
    : issueListTargets(
        capableEnvironments.map((e) => e.environmentId),
        filterProjects,
        search.hideProjects,
        listInput,
      );
  const list = useIssueList(targets);
  // Refreshing a list still loading would cancel it and start over, losing the scopes already read.
  useLiveRefresh(
    () => {
      if (!list.isPending) list.reload();
    },
    { key: JSON.stringify(targets) },
  );

  const [pagesAtom] = useState(() =>
    Atom.make<ReadonlyMap<EnvironmentId, HeldIssuePage>>(new Map()),
  );
  const [pages, setPages] = useAtom(pagesAtom);
  const listKey = JSON.stringify(targets);
  const held = holdIssuePages(list.answers, pages, listKey);
  const activeListKey = useRef<string | null>(null);
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- Tracks which listing is mounted when a continuation settles.
  useLayoutEffect(() => {
    activeListKey.current = listKey;
    return () => {
      activeListKey.current = null;
    };
  }, [listKey]);
  const loadPage = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const readPage = async (environmentId: EnvironmentId, cursors: IssueListCursors) => {
    const input = targets.find((target) => target.environmentId === environmentId)?.input;
    if (!input) return { failure: m(msg("The next page failed.")) };
    const result = await loadPage({ environmentId, input: { ...input, cursors } });
    if (result._tag !== "Failure") return result.value;
    const failure = squashAtomCommandFailure(result);
    return {
      failure: failure instanceof Error ? failure.message : m(msg("The next page failed.")),
    };
  };
  const [rereadPages] = useState(createIssuePageRereader);
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- A refreshed first page reads the pages "Load more" had reached again from the server, so they show what changed.
  useEffect(() => {
    rereadPages(held, readPage, (environmentId, next) =>
      setPages((current) => new Map(current).set(environmentId, next)),
    );
  });
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  // One tracker group's button carries on that tracker's scopes only.
  const loadMore = async (environmentId: EnvironmentId, host: string) => {
    const page = held.get(environmentId);
    const cursors = page ? issueCursorsForHost(page.nextCursors, host) : {};
    if (!page || page.rereading || Object.keys(cursors).length === 0 || loadingMore !== null)
      return;
    setLoadingMore(`${environmentId} ${host}`);
    const result = await readPage(environmentId, cursors);
    setLoadingMore(null);
    if (activeListKey.current !== listKey) return;
    setPages((current) =>
      applyIssueContinuations(current, list.readAnswers(), listKey, [
        { environmentId, page, result, cursors },
      ]),
    );
  };

  // Rows grouped per tracker account, so a tracker that cannot be read says so where its rows
  // would be, and each tracker's rows carry on from their own cursors.
  // The server names every tracker so the menu can switch hosts, but reads only the chosen one.
  const chosenHost = search.host?.toLowerCase();
  // A server older than `excludeProjectIds` or `accountId` still answers for hidden projects/accounts.
  const shown =
    chosenHost || hiddenProjects.size > 0
      ? new Map(
          [...held].map(([environmentId, page]) => [
            environmentId,
            {
              ...page,
              entries: page.entries.filter(
                (entry) =>
                  !hiddenProjects.has(
                    pullRequestProjectKey({ environmentId, id: entry.projectId }),
                  ) &&
                  (chosenHost === undefined || entry.host.toLowerCase() === chosenHost) &&
                  (chosenAccountFilter === undefined ||
                    (entry.accountId ?? null) === chosenAccountFilter),
              ),
              errors: page.errors.filter(
                (error) =>
                  !hiddenProjects.has(
                    pullRequestProjectKey({ environmentId, id: error.projectId }),
                  ),
              ),
              answer: {
                ...page.answer,
                scopes: page.answer.scopes?.filter(
                  (scope) =>
                    !hiddenProjects.has(
                      pullRequestProjectKey({ environmentId, id: scope.projectId }),
                    ) &&
                    (chosenHost === undefined || scope.host?.toLowerCase() === chosenHost) &&
                    (chosenAccountFilter === undefined ||
                      (scope.accountId ?? null) === chosenAccountFilter),
                ),
                trackers: chosenHost
                  ? page.answer.trackers.filter(
                      (tracker) => tracker.host.toLowerCase() === chosenHost,
                    )
                  : page.answer.trackers,
              },
            },
          ]),
        )
      : held;
  const groups = groupIssues(shown, debouncedQuery, projects, search.order ?? "updated");
  const filterScopes = issueFilterScopes(
    shown,
    projects.filter((project) => !hiddenProjects.has(pullRequestProjectKey(project))),
  );

  const hostOptions = hostOptionsFor(
    [...held.values()].flatMap((page) => page.answer.trackers),
    workspaces,
    search.host,
    search.account,
    resolve,
  );

  const updateSearch = (patch: { [Key in keyof IssuesSearch]?: IssuesSearch[Key] | undefined }) => {
    const merged = { ...search, ...patch };
    const host = merged.host || undefined;
    const account = host ? merged.account || undefined : undefined;
    const next: IssuesSearch = {
      who: merged.who ?? search.who,
      status: merged.status ?? search.status,
      ...(merged.hideProjects?.length ? { hideProjects: merged.hideProjects } : {}),
      ...(host ? { host } : {}),
      ...(account ? { account } : {}),
      q: merged.q || undefined,
      ...(merged.label?.length ? { label: merged.label } : {}),
      ...(merged.assignee ? { assignee: merged.assignee } : {}),
      ...(merged.order ? { order: merged.order } : {}),
      ...(merged.selectedEnvironmentId
        ? { selectedEnvironmentId: merged.selectedEnvironmentId }
        : {}),
      ...(merged.selectedProjectId ? { selectedProjectId: merged.selectedProjectId } : {}),
      ...(merged.selectedHost ? { selectedHost: merged.selectedHost } : {}),
      ...(merged.tracker ? { tracker: merged.tracker } : {}),
      ...(merged.scope ? { scope: merged.scope } : {}),
      ...(merged.key ? { key: merged.key } : {}),
    };
    writeIssueListPreferences(issueListPreferences(next));
    void navigate({ search: next });
  };
  const clearedSelection = {
    selectedEnvironmentId: undefined,
    selectedProjectId: undefined,
    selectedHost: undefined,
    tracker: undefined,
    scope: undefined,
    key: undefined,
  } as const;

  // One shared panel for the page, with a fixed sentinel ref, as the pull-request page does.
  const rightPanelRef = capableEnvironments.length === 0 ? null : ISSUES_PANEL_REF;
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelRef),
  );
  const selectedSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, rightPanelRef),
  );
  const panelSurface =
    selectedSurface?.kind === "issue" || selectedSurface?.kind === "pull-request"
      ? selectedSurface
      : null;
  const { active: panelAnimationsActive, durationMs } = usePanelAnimationSettings();
  const presenceValue = { activeSurface: panelSurface, surfaces: rightPanelState.surfaces };
  const presence = usePanelPresence(
    rightPanelState.isOpen && panelSurface !== null,
    presenceValue,
    panelAnimationsActive,
    rightPanelRef?.threadId ?? null,
    durationMs,
  );
  const renderedSurface = presence.value?.activeSurface ?? null;
  const panelEnvironmentId =
    (renderedSurface?.environmentId as EnvironmentId | undefined) ??
    capableEnvironments[0]?.environmentId ??
    null;

  const panelListEntry =
    renderedSurface?.kind === "issue"
      ? (groups
          .flatMap((group) => group.rows)
          .find(
            (row) =>
              row.environmentId === panelEnvironmentId &&
              issueEntryKey(row) ===
                issueEntryKey({
                  ...renderedSurface,
                  host: renderedSurface.host ?? row.host,
                  projectId: renderedSurface.projectId as ProjectId,
                }),
          ) ?? null)
      : null;

  const selectSurfaceInUrl = (surface: RightPanelSurface | null) =>
    updateSearch(
      surface?.kind === "issue"
        ? {
            selectedEnvironmentId: surface.environmentId as EnvironmentId | undefined,
            selectedProjectId: surface.projectId as ProjectId,
            selectedHost: surface.host,
            tracker: surface.tracker,
            scope: surface.scope,
            key: surface.key,
          }
        : clearedSelection,
    );

  const prefetchEntry = useIssueIntentPrefetch((target) =>
    groups.some((group) =>
      group.rows.some(
        (row) =>
          row.environmentId === target.environmentId &&
          issueEntryKey(row) === issueEntryKey(target),
      ),
    ),
  );
  const selectEntry = (entry: Omit<IssueRowTarget, "host"> & { readonly host?: string }) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().openIssue(rightPanelRef, entry);
    updateSearch({
      selectedEnvironmentId: entry.environmentId,
      selectedProjectId: entry.projectId,
      selectedHost: entry.host,
      tracker: entry.tracker,
      scope: entry.scope,
      key: entry.key,
    });
  };

  // A link into the page names an issue before any row was pressed.
  const urlNamedIssueRef = useRef(false);
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- mirrors the URL-linked issue into the right panel store, hiding it when history clears the selection
  useEffect(() => {
    const wasNamed = urlNamedIssueRef.current;
    urlNamedIssueRef.current = false;
    if (rightPanelRef === null) return;
    if (!search.tracker || !search.scope || !search.key || !search.selectedProjectId) {
      // Back past the first selection: hide the issue, keeping its tab and any open pull request.
      const store = useRightPanelStore.getState();
      const active = selectActiveRightPanelSurface(store.byThreadKey, rightPanelRef);
      if (wasNamed && active?.kind === "issue") store.close(rightPanelRef);
      return;
    }
    urlNamedIssueRef.current = true;
    useRightPanelStore.getState().openIssue(rightPanelRef, {
      ...(search.selectedEnvironmentId === undefined
        ? {}
        : { environmentId: search.selectedEnvironmentId }),
      projectId: search.selectedProjectId,
      ...(search.selectedHost === undefined ? {} : { host: search.selectedHost }),
      tracker: search.tracker,
      scope: search.scope,
      key: search.key,
    });
  }, [
    rightPanelRef,
    search.tracker,
    search.scope,
    search.key,
    search.selectedProjectId,
    search.selectedHost,
    search.selectedEnvironmentId,
  ]);

  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().closeSurfaces(
      rightPanelRef,
      surfaces.map((surface) => surface.id),
    );
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, rightPanelRef),
    );
  };
  const toggleRightPanel = () => {
    if (rightPanelRef === null) return;
    if (rightPanelState.isOpen) {
      useRightPanelStore.getState().close(rightPanelRef);
      updateSearch(clearedSelection);
      return;
    }
    if (panelSurface === null) return;
    useRightPanelStore.getState().show(rightPanelRef);
    selectSurfaceInUrl(panelSurface);
  };

  const readActiveCopyTarget = useActiveCopyReferenceReader({
    panelRef: rightPanelRef,
    fallbackEnvironmentId: panelEnvironmentId,
    fallbackIssueUrl: panelListEntry?.url ?? null,
    thread: null,
  });

  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const onRightPanelKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || panelSurface === null) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: { ...getShortcutContext(), rightPanelOpen: rightPanelState.isOpen },
    });
    if (command === "thread.copyReference") {
      const target = readActiveCopyTarget();
      if (target === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void copyActiveReference(target, { notifySuccess: true });
      return;
    }
    if (command === "rightPanel.close" && !rightPanelState.isOpen) return;
    if (command !== "rightPanel.toggle" && command !== "rightPanel.close") return;
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (command === "rightPanel.close") {
      if (!rightPanelTabsRef.current?.closeSelectedTabs()) closeSurfaces([panelSurface]);
    } else toggleRightPanel();
  });

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- subscribes to the document right panel shortcut
  useEffect(() => {
    document.addEventListener("keydown", onRightPanelKeyDown);
    return () => document.removeEventListener("keydown", onRightPanelKeyDown);
  }, []);

  const workspaceLabelByAccount = new Map(
    workspaces.map(
      (ws) =>
        [`${ws.tracker}\u0000${ws.host.toLowerCase()}\u0000${ws.accountParam}`, ws.label] as const,
    ),
  );
  // Every writable scope the workspace has, for quick-add & create modal.
  const writableScopes: ScopedIssueScope[] = filterScopes.map((item) => {
    const workspace =
      switcherWorkspaces.length > 1 && item.input.host
        ? workspaceLabelByAccount.get(
            `${item.input.tracker}\u0000${item.input.host.toLowerCase()}\u0000${accountParamFor(item.input.accountId)}`,
          )
        : undefined;
    return {
      environmentId: item.environmentId,
      scope: item.input,
      ...(workspace ? { workspace } : {}),
    };
  });

  const boardItems: BoardIssueItem[] = groups.flatMap((group) =>
    group.rows
      .map((row) => {
        const key = `${row.environmentId}:${issueEntryKey(row)}`;
        const stageOverride = optimisticStages[key];
        const priorityOverride = optimisticPriorities[key];
        const nextEntry =
          stageOverride !== undefined || priorityOverride !== undefined
            ? {
                ...row,
                ...(stageOverride !== undefined
                  ? {
                      state: {
                        ...row.state,
                        category:
                          stageOverride === "completed" || stageOverride === "canceled"
                            ? ("closed" as const)
                            : ("open" as const),
                        type: stageToLinearStateType(stageOverride),
                      },
                    }
                  : {}),
                ...(priorityOverride !== undefined ? { priority: priorityOverride } : {}),
              }
            : row;
        return { environmentId: row.environmentId, entry: nextEntry };
      })
      .filter((item) =>
        priorityFilter.size === 0 ? true : priorityFilter.has(item.entry.priority ?? "none"),
      ),
  );

  const selectedBoardKey = panelListEntry
    ? `${panelListEntry.environmentId}:${issueEntryKey(panelListEntry)}`
    : null;

  const handleBoardMoveStage = async (item: BoardIssueItem, targetStage: TaskBoardStage) => {
    const key = `${item.environmentId}:${issueEntryKey(item.entry)}`;
    setOptimisticStages((prev) => ({ ...prev, [key]: targetStage }));
    const desiredState =
      item.entry.tracker === "linear" || item.entry.tracker === "github-projects"
        ? stageToLinearStateType(targetStage)
        : targetStage === "completed" || targetStage === "canceled"
          ? "closed"
          : "open";
    const result = await setStateCommand({
      environmentId: item.environmentId,
      input: {
        projectId: item.entry.projectId,
        tracker: item.entry.tracker,
        host: item.entry.host,
        scope: item.entry.scope,
        key: item.entry.key,
        state: desiredState,
      },
    });
    if (result._tag === "Failure") {
      setOptimisticStages((prev) => omitKey(prev, key));
      return;
    }
    refreshIssueLists(item.environmentId);
    setOptimisticStages((prev) => omitKey(prev, key));
  };

  const handleBoardChangePriority = async (item: BoardIssueItem, priority: IssuePriority) => {
    const key = `${item.environmentId}:${issueEntryKey(item.entry)}`;
    setOptimisticPriorities((prev) => ({ ...prev, [key]: priority }));
    const result = await updateIssueCommand({
      environmentId: item.environmentId,
      input: {
        projectId: item.entry.projectId,
        tracker: item.entry.tracker,
        host: item.entry.host,
        scope: item.entry.scope,
        key: item.entry.key,
        priority,
      },
    });
    if (result._tag === "Failure") {
      setOptimisticPriorities((prev) => omitKey(prev, key));
      return;
    }
    refreshIssueLists(item.environmentId);
    setOptimisticPriorities((prev) => omitKey(prev, key));
  };

  const handleQuickCreate = async (input: {
    readonly target: ScopedIssueScope;
    readonly title: string;
    readonly stage: TaskBoardStage;
  }): Promise<boolean> => {
    const activePriority = priorityFilter.size === 1 ? [...priorityFilter][0] : undefined;
    const result = await createIssueCommand({
      environmentId: input.target.environmentId,
      input: {
        ...input.target.scope,
        title: input.title,
        body: "",
        labels: search.label ?? [],
        assignees: search.assignee ? [search.assignee] : [],
        ...(input.target.scope.tracker === "linear" ||
        input.target.scope.tracker === "github-projects"
          ? { state: stageToLinearStateType(input.stage) }
          : {}),
        ...(activePriority !== undefined ? { priority: activePriority } : {}),
      },
    });
    if (result._tag === "Failure") return false;
    refreshIssueLists(input.target.environmentId);
    return true;
  };

  const handleModalCreate = async (input: {
    readonly target: ScopedIssueScope;
    readonly title: string;
    readonly body: string;
    readonly stage: TaskBoardStage;
    readonly priority: IssuePriority;
    readonly dueDate: string | null;
    readonly labels: ReadonlyArray<string>;
  }): Promise<boolean> => {
    const result = await createIssueCommand({
      environmentId: input.target.environmentId,
      input: {
        ...input.target.scope,
        title: input.title,
        body: input.body,
        labels: [...input.labels],
        assignees: search.assignee ? [search.assignee] : [],
        ...(input.target.scope.tracker === "linear" ||
        input.target.scope.tracker === "github-projects"
          ? { state: stageToLinearStateType(input.stage) }
          : {}),
        priority: input.priority,
        dueDate: input.dueDate,
      },
    });
    if (result._tag === "Failure") return false;
    refreshIssueLists(input.target.environmentId);
    return true;
  };

  const togglePriorityFilter = (level: IssuePriority) => {
    setPriorityFilter((prev) => {
      const next = new Set(prev);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  };

  const showTracker = groups.length > 1;
  const noneAnswered = list.answers.length === 0;
  const activeWorkspaceHasNoProjects =
    activeWorkspace !== null && activeWorkspace.linkedProjectCount === 0;

  const listBody: ReactNode = !issuesSupported ? (
    <PullRequestsUnavailableState
      title={gt`Issues unavailable`}
      error={gt`Update this environment's Harpia server to browse issues.`}
    />
  ) : activeWorkspaceHasNoProjects ? (
    <Empty>
      <EmptyMedia variant="icon">
        <IssueGlyph.issue />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{gt`No projects linked to ${{ workspace: activeWorkspace.label }}`}</EmptyTitle>
        <EmptyDescription>
          <T>Link a project to this workspace in Settings to browse its issues here.</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            variant="default"
            onClick={() =>
              void navigate({ to: "/settings/source-control", hash: "issue-trackers" })
            }
          >
            <T>Open Settings</T>
          </Button>
          <Button
            variant="outline"
            onClick={() => updateSearch({ host: undefined, account: undefined })}
          >
            <T>Show all workspaces</T>
          </Button>
        </div>
      </EmptyContent>
    </Empty>
  ) : noneAnswered && list.isPending ? (
    <PullRequestListGhost />
  ) : noneAnswered && list.error ? (
    <PullRequestsUnavailableState
      error={list.error}
      onRetry={list.retry}
      refreshing={list.isPending}
    />
  ) : everyProjectHidden ? (
    <Empty>
      <EmptyMedia variant="icon">
        <IssueGlyph.issue />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Every project is hidden</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={() => updateSearch({ hideProjects: undefined })}>
          <T>Show all projects</T>
        </Button>
      </EmptyContent>
    </Empty>
  ) : groups.length === 0 ? (
    <Empty>
      <EmptyMedia variant="icon">
        <IssueGlyph.issue />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>No trackers to read</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Add a project whose remote is on a supported tracker.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  ) : (
    <div className="flex flex-col gap-6">
      {list.error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs">
          <span>
            <T>
              <Var>{list.error}</Var> Showing the issues that loaded.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={list.retry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {groups.map((group) => {
        const presentation = issueTrackerPresentation(group.tracker.tracker);
        const showScope = new Set(group.rows.map((row) => row.scope.toLowerCase())).size > 1;
        return (
          <section key={issueTrackerKey(group.tracker)} className="flex flex-col gap-1">
            <h2 className="flex min-w-0 items-center gap-1.5 whitespace-nowrap px-3 text-xs font-medium text-muted-foreground">
              <presentation.Icon aria-hidden className="size-3.5 shrink-0" />
              <span className="shrink-0">{presentation.providerName}</span>
              <span className="min-w-0 truncate font-normal">
                {activeWorkspace &&
                activeWorkspace.host.toLowerCase() === group.tracker.host.toLowerCase()
                  ? `· ${activeWorkspace.label} `
                  : presentation.providerName.toLowerCase() !== group.tracker.host
                    ? `· ${group.tracker.host} `
                    : null}
                ·{" "}
                {gt`${plural(
                  { count: group.tracker.projectCount },
                  {
                    one: part`${{ count: group.tracker.projectCount }} project`,
                    other: part`${{ count: group.tracker.projectCount }} projects`,
                  },
                )}`}
              </span>
            </h2>
            {!group.tracker.configured ? (
              <p className="px-3 text-sm text-muted-foreground">
                {group.tracker.detail === null
                  ? gt`This tracker cannot be read right now.`
                  : issueTrackerDetailText(group.tracker.detail, resolve)}
              </p>
            ) : null}
            {group.errors.map((error) => (
              <p
                key={`${error.environmentId}:${error.projectTitle}`}
                className="px-3 text-xs text-destructive"
              >
                {error.projectTitle}: {error.message}
              </p>
            ))}
            {group.tracker.configured && group.rows.length === 0 && group.errors.length === 0 ? (
              <p className="px-3 text-sm text-muted-foreground">
                {debouncedQuery ? (
                  <T>Nothing matches that.</T>
                ) : (
                  <T>No issues under these filters.</T>
                )}
              </p>
            ) : null}
            {group.rows.map((row, index) => {
              return (
                <Fragment key={`${row.environmentId}:${issueEntryKey(row)}`}>
                  {index > 0 ? <Separator /> : null}
                  <IssueRow
                    entry={row}
                    selected={row === panelListEntry}
                    showScope={showScope}
                    showTracker={showTracker}
                    {...(capableEnvironments.length > 1 && environmentLabels.has(row.environmentId)
                      ? { environmentLabel: environmentLabels.get(row.environmentId) }
                      : {})}
                    onSelect={selectEntry}
                    onIntent={prefetchEntry}
                  />
                </Fragment>
              );
            })}
            {group.more.map((environmentId) => {
              const page = held.get(environmentId);
              const moreFailure = page ? issueMoreFailureForHost(page, group.tracker.host) : null;
              return (
                <Fragment key={environmentId}>
                  {moreFailure === null ? null : (
                    <p className="px-3 text-xs text-destructive">{moreFailure}</p>
                  )}
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    className="self-start"
                    disabled={loadingMore !== null}
                    onClick={() => void loadMore(environmentId, group.tracker.host)}
                  >
                    {loadingMore === `${environmentId} ${group.tracker.host}` ? (
                      <T>Loading…</T>
                    ) : moreFailure === null ? (
                      <T>Load more</T>
                    ) : (
                      <T>Retry</T>
                    )}
                  </Button>
                </Fragment>
              );
            })}
          </section>
        );
      })}
    </div>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("issues", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="relative flex min-h-0 flex-1">
        <div className="@container/issue-list flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls={!rightPanelState.isOpen}
            className="relative bg-background"
          >
            <WorkspaceBreadcrumb ariaLabel={gt`Issues breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">
                  <T context="page title, list of issues">Issues</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            {switcherWorkspaces.length > 1 ? (
              <div className="flex items-center gap-1.5 [-webkit-app-region:no-drag]">
                <Separator orientation="vertical" className="mx-1 h-4" />
                <Menu>
                  <MenuTrigger
                    aria-label={gt`Switch workspace`}
                    render={
                      <Button
                        size="xs"
                        variant={activeWorkspace ? "secondary" : "outline"}
                        className="max-w-56"
                      />
                    }
                  >
                    <WorkspaceTrackerIcon
                      tracker={(activeWorkspace ?? switcherWorkspaces[0]!).tracker}
                    />
                    <span className="truncate font-medium">
                      {activeWorkspace ? activeWorkspace.label : gt`All workspaces`}
                    </span>
                    <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-60" />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    <MenuRadioGroup
                      value={
                        activeWorkspace
                          ? encodeTrackerFilterValue(
                              activeWorkspace.host,
                              activeWorkspace.accountParam,
                            )
                          : ""
                      }
                      onValueChange={(value) => {
                        const decoded = decodeTrackerFilterValue(value);
                        updateSearch({ host: decoded.host, account: decoded.account });
                      }}
                    >
                      <MenuRadioItem value="">
                        <span className="flex min-w-0 items-center gap-2">
                          <LayersIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span className="truncate">
                            <T>All workspaces</T>
                          </span>
                        </span>
                      </MenuRadioItem>
                      <MenuSeparator />
                      {switcherWorkspaces.map((ws) => {
                        const value = encodeTrackerFilterValue(ws.host, ws.accountParam);
                        return (
                          <MenuRadioItem key={value} value={value}>
                            <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                              <span className="flex min-w-0 items-center gap-2">
                                <WorkspaceTrackerIcon tracker={ws.tracker} />
                                <span className="truncate font-medium">{ws.label}</span>
                              </span>
                              {ws.account ? (
                                <>
                                  {" "}
                                  <span className="shrink-0 text-xs text-muted-foreground">
                                    {ws.account}
                                  </span>
                                </>
                              ) : null}
                            </span>
                          </MenuRadioItem>
                        );
                      })}
                    </MenuRadioGroup>
                  </MenuPopup>
                </Menu>
              </div>
            ) : null}
            <div className="min-w-0 flex-1" />
            <div
              className="flex items-center gap-1 [-webkit-app-region:no-drag]"
              data-workspace-titlebar-controls
            >
              <PanelLayoutControls
                showTerminalControl={false}
                showThreadPanelControl={false}
                terminalAvailable={false}
                terminalOpen={false}
                terminalShortcutLabel={null}
                threadPanelOpen={false}
                threadPanelPresentation="inline"
                threadPanelShortcutLabel={null}
                onToggleThreadPanel={() => undefined}
                rightPanelAvailable={panelSurface !== null}
                rightPanelOpen={rightPanelState.isOpen}
                rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
                rightPanelUnavailableLabel={gt`Select an issue first`}
                onToggleTerminal={() => undefined}
                onToggleRightPanel={toggleRightPanel}
              />
            </div>
          </WorkspacePageHeader>

          <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer
              width="expanded"
              className={cn("min-h-full gap-4", viewMode === "board" && "max-w-none px-4")}
            >
              {/* BidChex-inspired compact toolbar */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 basis-full @lg/issue-list:min-w-48 @lg/issue-list:basis-0 @lg/issue-list:flex-1">
                  <PullRequestSearchInput
                    value={search.q ?? ""}
                    label={gt`Search issues`}
                    placeholder={gt`Search tasks & issues...`}
                    busy={
                      (search.q ?? "") !== debouncedQuery ||
                      (debouncedQuery.length > 0 && list.isPending)
                    }
                    onChange={(q) => updateSearch({ q: q || undefined })}
                    onSubmit={(q) => updateSearch({ q: q || undefined })}
                  />
                </div>

                {/* Expandable My Tasks pill (BidChex signature) */}
                <div className="inline-flex h-8 items-center rounded-md border border-border/80 bg-card p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      if (myTasksExpanded) {
                        setMyTasksExpanded(false);
                        if (search.who !== "all") updateSearch({ who: "all" });
                      } else {
                        setMyTasksExpanded(true);
                        if (search.who === "all") updateSearch({ who: "assigned" });
                      }
                    }}
                    className={cn(
                      "inline-flex h-full items-center gap-1.5 rounded px-2 font-medium transition-colors",
                      search.who !== "all"
                        ? "bg-primary/15 text-primary"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <UserCheckIcon className="size-3.5" />
                    <span>
                      <T>My Tasks</T>
                    </span>
                  </button>
                  {myTasksExpanded ? (
                    <div className="ms-0.5 flex items-center gap-0.5 border-s border-border/60 ps-1">
                      {(
                        [
                          { value: "assigned", label: msg("Assigned") },
                          { value: "authored", label: msg("Created") },
                          { value: "mentioned", label: msg("Mentioned") },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => updateSearch({ who: opt.value })}
                          className={cn(
                            "rounded px-1.5 py-0.5 text-2xs transition-colors",
                            search.who === opt.value
                              ? "bg-accent font-medium text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {resolve(opt.label)}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <Popover open={priorityMenuOpen} onOpenChange={setPriorityMenuOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        size="sm"
                        variant={priorityFilter.size > 0 ? "secondary" : "outline"}
                      />
                    }
                  >
                    <SlidersHorizontalIcon className="size-3.5" />
                    <span>
                      {priorityFilter.size > 0
                        ? gt`Priority · ${{ count: priorityFilter.size }}`
                        : gt`Priority`}
                    </span>
                  </PopoverTrigger>
                  <PopoverPopup
                    align="start"
                    side="bottom"
                    sideOffset={4}
                    width="auto"
                    padding="none"
                  >
                    <div className="flex min-w-40 flex-col p-1">
                      {PRIORITY_ORDER.map((level) => {
                        const active = priorityFilter.has(level);
                        return (
                          <button
                            key={level}
                            type="button"
                            onClick={() => togglePriorityFilter(level)}
                            className={cn(
                              "flex items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent",
                              active && "bg-accent/60 font-medium",
                            )}
                          >
                            <span className="flex items-center gap-2">
                              <TaskPriorityIcon priority={level} />
                              <span>{priorityLabel(level)}</span>
                            </span>
                            {active ? (
                              <span aria-hidden className="text-3xs text-primary">
                                ✓
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                      {priorityFilter.size > 0 ? (
                        <button
                          type="button"
                          onClick={() => setPriorityFilter(new Set())}
                          className="mt-1 border-t border-border/60 px-2 py-1 text-center text-2xs text-muted-foreground hover:text-foreground"
                        >
                          <T>Clear priority</T>
                        </button>
                      ) : null}
                    </div>
                  </PopoverPopup>
                </Popover>

                {viewMode === "board" ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button size="sm" variant="outline">
                          <ArrowDownUpIcon aria-hidden className="size-3.5" />
                          <span>
                            {boardSort === "priority"
                              ? gt`Priority`
                              : boardSort === "dueDate"
                                ? gt`Due date`
                                : boardSort === "created"
                                  ? gt`Newest`
                                  : gt`Updated`}
                          </span>
                        </Button>
                      }
                    />
                    <MenuPopup align="end">
                      <MenuRadioGroup
                        value={boardSort}
                        onValueChange={(val) => setBoardSort(val as BoardSortMode)}
                      >
                        <MenuRadioItem value="priority">
                          <T>Priority</T>
                        </MenuRadioItem>
                        <MenuRadioItem value="dueDate">
                          <T>Due date</T>
                        </MenuRadioItem>
                        <MenuRadioItem value="updated">
                          <T>Recently updated</T>
                        </MenuRadioItem>
                        <MenuRadioItem value="created">
                          <T>Newest</T>
                        </MenuRadioItem>
                      </MenuRadioGroup>
                    </MenuPopup>
                  </Menu>
                ) : (
                  <PullRequestCompactFilterMenu
                    label={gt`Sort issues`}
                    triggerIcon={<ArrowDownUpIcon aria-hidden className="size-4" />}
                    triggerLabel={gt({ context: "verb, button that sorts a list" })`Sort`}
                    outlined
                    value={search.order ?? "updated"}
                    options={resolveFilterOptions(SORT_OPTIONS, resolve)}
                    onChange={(order) =>
                      updateSearch({ order: order === "created" ? "created" : undefined })
                    }
                  />
                )}

                <IssueFiltersMenu
                  state={search.status}
                  stateOptions={resolveFilterOptions(STATE_TABS, resolve)}
                  onState={(status) => updateSearch({ status })}
                  involvement={search.who}
                  involvementOptions={resolveFilterOptions(INVOLVEMENT_TABS, resolve)}
                  onInvolvement={(who) => updateSearch({ who })}
                  scopes={filterScopes}
                  labels={search.label ?? []}
                  onLabels={(label) => updateSearch({ label })}
                  assignee={search.assignee}
                  onAssignee={(assignee) => updateSearch({ assignee })}
                  projects={filterProjects}
                  hiddenProjects={hiddenProjects}
                  onHiddenProjects={(hideProjects) => updateSearch({ hideProjects })}
                />
                <SavedViewsMenu
                  kind={ISSUE_SAVED_VIEWS}
                  preferences={search}
                  onApply={(view) =>
                    // Explicit clears replace the old list scope; the selected issue stays open.
                    updateSearch({
                      who: view.who,
                      status: view.status,
                      hideProjects: view.hideProjects,
                      host: view.host,
                      account: view.account,
                      q: view.q,
                      label: view.label,
                      assignee: view.assignee,
                      order: view.order,
                    })
                  }
                />
                {hostOptions.length > 1 ? (
                  <FilterMenu
                    label={gt`Filter by tracker`}
                    value={encodeTrackerFilterValue(search.host, search.account)}
                    options={hostOptions}
                    onChange={(value) => {
                      const next = decodeTrackerFilterValue(value);
                      updateSearch({ host: next.host, account: next.account });
                    }}
                  />
                ) : null}

                {viewMode === "board" ? (
                  <Button
                    size="sm"
                    variant={showCanceled ? "secondary" : "outline"}
                    onClick={() => setShowCanceled((prev) => !prev)}
                  >
                    <span>
                      <T>Canceled</T>
                    </span>
                  </Button>
                ) : null}

                <div className="inline-flex h-8 items-center rounded-md border border-border/80 bg-card p-0.5">
                  <button
                    type="button"
                    aria-label={gt`Board view`}
                    onClick={() => setViewMode("board")}
                    className={cn(
                      "inline-flex h-full items-center gap-1 rounded px-2 text-xs font-medium transition-colors",
                      viewMode === "board"
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <KanbanIcon className="size-3.5" />
                    <span>
                      <T>Board</T>
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={gt`List view`}
                    onClick={() => setViewMode("list")}
                    className={cn(
                      "inline-flex h-full items-center gap-1 rounded px-2 text-xs font-medium transition-colors",
                      viewMode === "list"
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <ListIcon className="size-3.5" />
                    <span>
                      <T>List</T>
                    </span>
                  </button>
                </div>

                {writableScopes.length > 0 ? (
                  <Button size="sm" onClick={() => setCreateModalStage("todo")}>
                    <PlusIcon className="size-3.5" />
                    <span>
                      <T>New task</T>
                    </span>
                  </Button>
                ) : null}

                <Button
                  size="icon"
                  variant="outline"
                  aria-label={gt`Refresh issues`}
                  onClick={list.refresh}
                  disabled={list.isPending}
                >
                  <RefreshIcon size="md" refreshing={list.isPending} />
                </Button>
              </div>

              {viewMode === "board" &&
              issuesSupported &&
              !everyProjectHidden &&
              !activeWorkspaceHasNoProjects &&
              groups.length > 0 ? (
                <TaskBoard
                  items={boardItems}
                  loading={noneAnswered && list.isPending}
                  sortMode={boardSort}
                  showCanceled={showCanceled}
                  selectedKey={selectedBoardKey}
                  writableScopes={writableScopes}
                  onSelectItem={(item) =>
                    selectEntry({ ...item.entry, environmentId: item.environmentId })
                  }
                  onHoverItem={(item) =>
                    prefetchEntry({ ...item.entry, environmentId: item.environmentId })
                  }
                  onMoveStage={(item, stage) => void handleBoardMoveStage(item, stage)}
                  onChangePriority={(item, priority) =>
                    void handleBoardChangePriority(item, priority)
                  }
                  onQuickCreate={handleQuickCreate}
                  onOpenCreateModal={(stage) => setCreateModalStage(stage)}
                />
              ) : (
                listBody
              )}
            </WorkspacePageContainer>
          </div>
          {createModalStage !== null ? (
            <TaskCreateModal
              open
              initialStage={createModalStage}
              scopes={writableScopes}
              defaultLabels={search.label ?? []}
              {...(priorityFilter.size === 1 ? { defaultPriority: [...priorityFilter][0]! } : {})}
              onClose={() => setCreateModalStage(null)}
              onCreate={handleModalCreate}
            />
          ) : null}
        </div>

        {presence.present &&
        renderedSurface &&
        panelEnvironmentId !== null &&
        rightPanelRef !== null ? (
          <RightPanelTabs
            ref={rightPanelTabsRef}
            mode="inline"
            open={rightPanelState.isOpen}
            keybindings={keybindings}
            getShortcutContext={getShortcutContext}
            widthStorageKey="harpia:issue-panel-width"
            defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
            surfaces={presence.value?.surfaces ?? []}
            environmentId={panelEnvironmentId}
            activeSurfaceId={renderedSurface.id}
            pendingSurfaceIds={EMPTY_SET}
            previewSessions={EMPTY_RECORD}
            desktopByTabId={EMPTY_RECORD}
            terminalLabelsById={EMPTY_MAP}
            onActivate={(surface) => {
              useRightPanelStore.getState().activateSurface(rightPanelRef, surface.id);
              selectSurfaceInUrl(surface);
            }}
            onCloseSurface={(surface) => closeSurfaces([surface])}
            onCloseSelectedSurfaces={closeSurfaces}
            onCloseOtherSurfaces={(surface) => {
              useRightPanelStore.getState().closeOtherSurfaces(rightPanelRef, surface.id);
              selectSurfaceInUrl(surface);
            }}
            onCloseSurfacesToRight={(surface) => {
              useRightPanelStore.getState().closeSurfacesToRight(rightPanelRef, surface.id);
              selectSurfaceInUrl(
                selectActiveRightPanelSurface(
                  useRightPanelStore.getState().byThreadKey,
                  rightPanelRef,
                ),
              );
            }}
            onCloseAllSurfaces={() => {
              useRightPanelStore.getState().closeAllSurfaces(rightPanelRef);
              selectSurfaceInUrl(null);
            }}
            onMoveSurfaces={(surfaceIds, targetId) =>
              useRightPanelStore.getState().moveSurfaces(rightPanelRef, surfaceIds, targetId)
            }
            onCopyFilePath={() => undefined}
            onAddBrowser={() => undefined}
            onAddBrowserInProfile={() => undefined}
            onAddTerminal={() => undefined}
            onAddDiff={() => undefined}
            onAddFiles={() => undefined}
            onAddPullRequest={() => undefined}
            onAddPullRequests={() => undefined}
            onAddDevice={() => undefined}
            browserAvailable={false}
            terminalAvailable={false}
            diffAvailable={false}
            filesAvailable={false}
            pullRequestAvailable={false}
            pullRequestsAvailable={false}
            deviceAvailable={false}
          >
            <PullRequestMarkdownPanelContext value={rightPanelRef}>
              {renderedSurface.kind === "issue" ? (
                <IssueDetailPanel
                  key={`${panelEnvironmentId}:${renderedSurface.id}`}
                  environmentId={panelEnvironmentId}
                  listEntry={panelListEntry}
                  reference={issuePanelReference({
                    projectId: renderedSurface.projectId as ProjectId,
                    tracker: renderedSurface.tracker as IssueTrackerKind,
                    host: renderedSurface.host,
                    scope: renderedSurface.scope,
                    key: renderedSurface.key,
                  })}
                  onSelectPullRequest={(reference) => {
                    useRightPanelStore.getState().openPullRequest(rightPanelRef, {
                      projectId: reference.projectId,
                      repository: reference.repository,
                      number: reference.number,
                      ...(reference.host === undefined ? {} : { host: reference.host }),
                      environmentId: panelEnvironmentId,
                    });
                  }}
                  onSelectIssue={({ host, ...reference }) =>
                    selectEntry({
                      ...reference,
                      ...(host === undefined ? {} : { host }),
                      environmentId: panelEnvironmentId,
                    })
                  }
                />
              ) : (
                <PullRequestDetailPanel
                  key={renderedSurface.id}
                  getShortcutContext={getShortcutContext}
                  shortcutsEnabled={panelSurface?.id === renderedSurface.id}
                  environmentId={panelEnvironmentId}
                  reference={{
                    projectId: (renderedSurface as PullRequestSurface).projectId as ProjectId,
                    repository: (renderedSurface as PullRequestSurface).repository,
                    number: (renderedSurface as PullRequestSurface).number,
                    ...((renderedSurface as PullRequestSurface).host
                      ? { host: (renderedSurface as PullRequestSurface).host }
                      : {}),
                  }}
                />
              )}
            </PullRequestMarkdownPanelContext>
          </RightPanelTabs>
        ) : null}
      </div>
    </SidebarInset>
  );
}

function WorkspaceTrackerIcon({ tracker }: { readonly tracker: IssueTrackerKind }) {
  const { Icon } = issueTrackerPresentation(tracker);
  return <Icon aria-hidden className="size-3.5 shrink-0" />;
}

function FilterMenu<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<PullRequestFilterOption<Value>>;
  onChange: (value: Value) => void;
}) {
  const current = options.find((option) => option.value === value) ?? options[0];
  if (!current) return null;
  return (
    <Menu>
      <MenuTrigger aria-label={`${label}: ${current.label}`} render={<Button variant="outline" />}>
        <PullRequestFilterOptionIcon option={current} />
        <span className="truncate">{current.label}</span>
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup value={value} onValueChange={(next) => onChange(next as Value)}>
          {options.map((option) => (
            <MenuRadioItem
              key={option.value}
              value={option.value}
              disabled={option.unavailable !== undefined}
            >
              <span className="flex min-w-0 items-center gap-2">
                <PullRequestFilterOptionIcon option={option} />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
