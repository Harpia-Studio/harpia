import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  BookOpen,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Download,
  Globe,
  HardDrive,
  KeyRound,
  Keyboard,
  Layers,
  Link2,
  Monitor,
  Plug,
  Puzzle,
  RefreshCw,
  Scale,
  Server,
  Shield,
  Sliders,
  Stethoscope,
  Users,
  X,
} from "lucide-react";
import type {
  AgentAccountRecord,
  AgentDefinition,
  ApiKeyMeta,
  AutomationSpec,
  BotProfile,
  BrowserSessionInfo,
  ChromiumBinaryInfo,
  CliProfileMeta,
  ComputerUseCapabilities,
  DetectedAgentInfo,
  DiagnosticBundleResult,
  DoctorReport,
  GlobalRulesAgentTarget,
  HarpiaTransport,
  McpServerRecord,
  MemorySearchHit,
  PairedServerRecord,
  PluginRecord,
  ScopedSecretMeta,
  SshHostRecord,
  TrackerWorkspaceConfig,
  VaultStatusInfo,
  VmRecipeRecord,
  WorkspaceSpaceReport,
} from "@harpia/protocol";
import type { SettingsTabId, StatusBarVisibility } from "../store/useHarpiaStore";
import type { HarpiaLocale } from "../i18n";
import {
  AccountCreateForm,
  AppearanceThemeControls,
  AutomationCreateForm,
  BotCreateForm,
  GlobalRulesSyncPanel,
  McpServerAddForm,
  MemoryPageCreateForm,
  SshHostAddForm,
  VaultQuickCreateForm,
} from "./settings/SettingsCrudPanels";

export interface SettingsModalProps {
  open: boolean;
  activeTab: SettingsTabId;
  transport: HarpiaTransport;
  thirdPartyLicensesText?: string;
  appRailVisible: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  locale: HarpiaLocale;
  statusBarVisibility: StatusBarVisibility;
  onSelectTab: (tab: SettingsTabId) => void;
  onClose: () => void;
  onSetAppRailVisible: (v: boolean) => void;
  onSetSidebarOpen: (v: boolean) => void;
  onSetSidebarWidth: (w: number) => void;
  onSetLocale: (l: HarpiaLocale) => void;
  onToggleStatusBarWidget: (key: keyof StatusBarVisibility) => void;
}

interface NavGroup {
  label: string;
  items: { id: SettingsTabId; label: string; icon: typeof Cpu }[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: "AI Capabilities",
    items: [
      { id: "agents", label: "Agents & Catalog", icon: Cpu },
      { id: "accounts", label: "AI Provider Accounts", icon: Users },
      { id: "rules", label: "Global Rules", icon: BookOpen },
      { id: "memory", label: "AI Memory Wiki", icon: Layers },
      { id: "mcp", label: "MCP Servers", icon: Plug },
      { id: "vault", label: "Secrets & Vault", icon: Shield },
    ],
  },
  {
    label: "Set Up",
    items: [
      { id: "general", label: "General & Cleanup", icon: HardDrive },
      { id: "bots", label: "Bots", icon: Bot },
      { id: "appearance", label: "Appearance & Layout", icon: Sliders },
    ],
  },
  {
    label: "Workflows",
    items: [
      { id: "automations", label: "Automations", icon: Clock },
      { id: "connectors", label: "Connectors & WakaTime", icon: Link2 },
      { id: "browser", label: "Browser & Computer Use", icon: Globe },
    ],
  },
  {
    label: "Interface, Remote & System",
    items: [
      { id: "remote", label: "SSH, Paired & VMs", icon: Server },
      { id: "plugins", label: "Plugins", icon: Puzzle },
      { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
      { id: "doctor", label: "Environment Doctor", icon: Stethoscope },
      { id: "licenses", label: "Open Source Licenses", icon: Scale },
    ],
  },
];

const SHORTCUT_LIST = [
  { keys: "Ctrl+K / Cmd+K", action: "Open Command Palette" },
  { keys: "Ctrl+P / Cmd+P", action: "Quick Open Workspace" },
  { keys: "Ctrl+, / Cmd+,", action: "Open Settings" },
  { keys: "Ctrl+B / Cmd+B", action: "Toggle Projects Sidebar" },
  { keys: "Alt+Left / Alt+Right", action: "Workspace History Back / Forward" },
  { keys: "Escape", action: "Close Active Dialog or Palette" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function SettingsModal({
  open,
  activeTab,
  transport,
  thirdPartyLicensesText,
  appRailVisible,
  sidebarOpen,
  sidebarWidth,
  locale,
  statusBarVisibility,
  onSelectTab,
  onClose,
  onSetAppRailVisible,
  onSetSidebarOpen,
  onSetSidebarWidth,
  onSetLocale,
  onToggleStatusBarWidget,
}: SettingsModalProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live RPC data per tab
  const [agentsCatalog, setAgentsCatalog] = useState<AgentDefinition[]>([]);
  const [installedAgents, setInstalledAgents] = useState<DetectedAgentInfo[]>([]);
  const [accounts, setAccounts] = useState<AgentAccountRecord[]>([]);
  const [memoryQuery, setMemoryQuery] = useState("");
  const [settingsSearch, setSettingsSearch] = useState("");
  const [memoryHits, setMemoryHits] = useState<MemorySearchHit[]>([]);
  const [memorySearching, setMemorySearching] = useState(false);
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);
  const [vaultStatus, setVaultStatus] = useState<VaultStatusInfo | null>(null);
  const [cliProfiles, setCliProfiles] = useState<CliProfileMeta[]>([]);
  const [scopedSecrets, setScopedSecrets] = useState<ScopedSecretMeta[]>([]);
  const [apiKeys, setApiKeys] = useState<ApiKeyMeta[]>([]);
  const [spaceReport, setSpaceReport] = useState<WorkspaceSpaceReport | null>(null);
  const [bots, setBots] = useState<BotProfile[]>([]);
  const [automations, setAutomations] = useState<AutomationSpec[]>([]);
  const [connectors, setConnectors] = useState<TrackerWorkspaceConfig[]>([]);
  const [browsers, setBrowsers] = useState<ChromiumBinaryInfo[]>([]);
  const [browserSessions, setBrowserSessions] = useState<BrowserSessionInfo[]>([]);
  const [computerCaps, setComputerCaps] = useState<ComputerUseCapabilities | null>(null);
  const [sshHosts, setSshHosts] = useState<SshHostRecord[]>([]);
  const [pairedServers, setPairedServers] = useState<PairedServerRecord[]>([]);
  const [vmRecipes, setVmRecipes] = useState<VmRecipeRecord[]>([]);
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null);
  const [bundleResult, setBundleResult] = useState<DiagnosticBundleResult | null>(null);
  const [exportingBundle, setExportingBundle] = useState(false);
  const [copiedBundle, setCopiedBundle] = useState(false);
  const loadSeqRef = useRef(0);
  const memorySeqRef = useRef(0);
  const bundleSeqRef = useRef(0);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    memorySeqRef.current += 1;
    bundleSeqRef.current += 1;
    setMemoryHits([]);
    setMemorySearching(false);
    setBundleResult(null);
    setExportingBundle(false);
    setCopiedBundle(false);
  }, [transport]);

  useEffect(() => {
    if (open) {
      closeBtnRef.current?.focus();
    }
  }, [open]);

  const loadActiveTab = useCallback(async () => {
    if (!open) return;
    const seq = ++loadSeqRef.current;
    if (
      activeTab === "appearance" ||
      activeTab === "shortcuts" ||
      activeTab === "licenses" ||
      activeTab === "rules" ||
      activeTab === "memory"
    ) {
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      switch (activeTab) {
        case "agents": {
          const [cat, inst] = await Promise.all([
            transport.call<AgentDefinition[]>("agent.catalog", null),
            transport.call<DetectedAgentInfo[]>("agent.installed", null),
          ]);
          if (seq !== loadSeqRef.current) return;
          setAgentsCatalog(cat);
          setInstalledAgents(inst);
          break;
        }
        case "accounts": {
          const list = await transport.call<AgentAccountRecord[]>("account.list", {
            provider: null,
          });
          if (seq !== loadSeqRef.current) return;
          setAccounts(list);
          break;
        }
        case "mcp": {
          const list = await transport.call<McpServerRecord[]>("mcp.server.list", null);
          if (seq !== loadSeqRef.current) return;
          setMcpServers(list);
          break;
        }
        case "vault": {
          const [st, cli, sec, keys] = await Promise.all([
            transport.call<VaultStatusInfo>("vault.status", null),
            transport.call<CliProfileMeta[]>("vault.cli.list", null),
            transport.call<ScopedSecretMeta[]>("vault.secret.list", { projectId: null }),
            transport.call<ApiKeyMeta[]>("vault.apikey.list", null),
          ]);
          if (seq !== loadSeqRef.current) return;
          setVaultStatus(st);
          setCliProfiles(cli);
          setScopedSecrets(sec);
          setApiKeys(keys);
          break;
        }
        case "general": {
          const report = await transport.call<WorkspaceSpaceReport>("workspace.spaceAnalysis", null);
          if (seq !== loadSeqRef.current) return;
          setSpaceReport(report);
          break;
        }
        case "bots": {
          const list = await transport.call<BotProfile[]>("bot.list", null);
          if (seq !== loadSeqRef.current) return;
          setBots(list);
          break;
        }
        case "automations": {
          const list = await transport.call<AutomationSpec[]>("automation.list", null);
          if (seq !== loadSeqRef.current) return;
          setAutomations(list);
          break;
        }
        case "connectors": {
          const list = await transport.call<TrackerWorkspaceConfig[]>(
            "connector.config.list",
            null
          );
          if (seq !== loadSeqRef.current) return;
          setConnectors(list);
          break;
        }
        case "browser": {
          const [bins, sessions, caps] = await Promise.all([
            transport.call<ChromiumBinaryInfo[]>("browser.binaries", null),
            transport.call<BrowserSessionInfo[]>("browser.session.list", null),
            transport.call<ComputerUseCapabilities>("computer.capabilities", null),
          ]);
          if (seq !== loadSeqRef.current) return;
          setBrowsers(bins);
          setBrowserSessions(sessions);
          setComputerCaps(caps);
          break;
        }
        case "remote": {
          const [hosts, paired, vms] = await Promise.all([
            transport.call<SshHostRecord[]>("remote.ssh.list", null),
            transport.call<PairedServerRecord[]>("remote.pair.list", null),
            transport.call<VmRecipeRecord[]>("remote.vm.recipeList", null),
          ]);
          if (seq !== loadSeqRef.current) return;
          setSshHosts(hosts);
          setPairedServers(paired);
          setVmRecipes(vms);
          break;
        }
        case "plugins": {
          const list = await transport.call<PluginRecord[]>("plugin.list", null);
          if (seq !== loadSeqRef.current) return;
          setPlugins(list);
          break;
        }
        case "doctor": {
          const report = await transport.call<DoctorReport>("diagnostics.doctor", null);
          if (seq !== loadSeqRef.current) return;
          setDoctorReport(report);
          setBundleResult(null);
          break;
        }
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [open, activeTab, transport]);

  useEffect(() => {
    void loadActiveTab();
  }, [loadActiveTab]);

  const searchMemory = async () => {
    const seq = ++memorySeqRef.current;
    const q = memoryQuery.trim();
    if (!q) {
      setMemoryHits([]);
      setError(null);
      return;
    }
    setMemorySearching(true);
    setError(null);
    try {
      const hits = await transport.call<MemorySearchHit[]>("memory.search", {
        query: q,
        projectId: null,
      });
      if (seq !== memorySeqRef.current) return;
      setMemoryHits(hits);
    } catch (err) {
      if (seq !== memorySeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === memorySeqRef.current) {
        setMemorySearching(false);
      }
    }
  };

  const exportBundle = async () => {
    if (exportingBundle) return;
    const seq = ++bundleSeqRef.current;
    setExportingBundle(true);
    setError(null);
    try {
      const res = await transport.call<DiagnosticBundleResult>("diagnostics.bundle.export", null);
      if (seq !== bundleSeqRef.current) return;
      setBundleResult(res);
      setCopiedBundle(false);
    } catch (err) {
      if (seq !== bundleSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === bundleSeqRef.current) {
        setExportingBundle(false);
      }
    }
  };

  const copyBundle = async () => {
    if (!bundleResult) return;
    try {
      await navigator.clipboard.writeText(bundleResult.summaryJson);
      setCopiedBundle(true);
    } catch {
      setError("Clipboard access unavailable in this context.");
    }
  };

  if (!open) return null;

  const installedById = new Map(installedAgents.map((a) => [a.definition.id, a]));

  const RULE_TARGETS: GlobalRulesAgentTarget[] = [
    "claude",
    "codex",
    "gemini",
    "opencode",
    "copilot",
    "qwen-code",
    "droid",
    "amp",
    "pi",
    "goose",
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="harpia-settings-title"
        className="harpia-modal-surface flex h-[82vh] w-full max-w-5xl overflow-hidden rounded-xl border border-harpia-border bg-harpia-surface shadow-2xl"
      >
        {/* Left Grouped Sidebar */}
        <aside className="flex w-60 shrink-0 flex-col border-r border-harpia-border bg-[#12151b]">
          <div className="flex items-center justify-between border-b border-harpia-border px-4 py-3">
            <h2 id="harpia-settings-title" className="text-sm font-semibold text-harpia-text">
              Settings
            </h2>
            <span className="font-mono text-[10px] text-harpia-muted">Harpia</span>
          </div>
          <div className="border-b border-harpia-border px-3 py-2">
            <input
              type="search"
              value={settingsSearch}
              onChange={(e) => setSettingsSearch(e.target.value)}
              placeholder="Search settings..."
              aria-label="Search settings sections"
              className="w-full rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1 text-xs text-harpia-text placeholder:text-harpia-muted focus:border-harpia-accent focus:outline-none"
            />
          </div>
          <nav aria-label="Settings sections" className="flex-1 space-y-4 overflow-y-auto p-3">
            {NAV_GROUPS.map((group) => {
              const q = settingsSearch.trim().toLowerCase();
              const filteredItems = q
                ? group.items.filter(
                    (it) =>
                      it.label.toLowerCase().includes(q) ||
                      it.id.toLowerCase().includes(q) ||
                      group.label.toLowerCase().includes(q)
                  )
                : group.items;
              if (filteredItems.length === 0) return null;
              return (
              <div key={group.label}>
                <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider text-harpia-muted">
                  {group.label}
                </div>
                <div className="space-y-0.5">
                  {filteredItems.map((item) => {
                    const Icon = item.icon;
                    const active = item.id === activeTab;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelectTab(item.id)}
                        className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs ${
                          active
                            ? "bg-harpia-accent/15 font-medium text-harpia-text ring-1 ring-harpia-accent/35"
                            : "text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
                        }`}
                      >
                        <Icon
                          className={`h-3.5 w-3.5 shrink-0 ${
                            active ? "text-harpia-accent" : "text-harpia-muted"
                          }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              );
            })}
          </nav>
        </aside>

        {/* Right Pane Content */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center justify-between border-b border-harpia-border px-5 py-3">
            <div className="text-sm font-semibold text-harpia-text">
              {NAV_GROUPS.flatMap((g) => g.items).find((i) => i.id === activeTab)?.label ??
                "Settings"}
            </div>
            <div className="flex items-center gap-2">
              {activeTab !== "appearance" &&
              activeTab !== "shortcuts" &&
              activeTab !== "licenses" &&
              activeTab !== "rules" &&
              activeTab !== "memory" ? (
                <button
                  type="button"
                  onClick={() => void loadActiveTab()}
                  disabled={loading}
                  className="inline-flex items-center gap-1 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs text-harpia-text hover:border-harpia-accent/60 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin motion-reduce:animate-none" : ""}`} />
                  Refresh
                </button>
              ) : null}
              <button
                ref={closeBtnRef}
                type="button"
                aria-label="Close settings"
                onClick={onClose}
                className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>

          <div className="flex-1 overflow-y-auto p-5">
            {error ? (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            ) : null}

            {loading ? (
              <div className="py-12 text-center text-xs text-harpia-muted">Loading settings...</div>
            ) : (
              <>
                {activeTab === "agents" ? (
                  <div className="space-y-3">
                    <p className="text-xs text-harpia-muted">
                      Built-in AI coding agent catalog and PATH detection ({installedAgents.filter((a) => a.installed).length} installed).
                    </p>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {agentsCatalog.map((agent) => {
                        const detected = installedById.get(agent.id);
                        return (
                          <div
                            key={agent.id}
                            className="rounded-lg border border-harpia-border bg-harpia-bg p-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-harpia-text">
                                {agent.name}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                  detected?.installed
                                    ? "bg-emerald-500/15 text-emerald-300"
                                    : "bg-harpia-elevated text-harpia-muted"
                                }`}
                              >
                                {detected?.installed ? "Installed" : "Not found"}
                              </span>
                            </div>
                            <div className="mt-1 font-mono text-[11px] text-harpia-muted">
                              {agent.detectCmd} ({agent.surface})
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {activeTab === "accounts" ? (
                  <div className="space-y-3">
                    <AccountCreateForm transport={transport} onCreated={() => void loadActiveTab()} />
                    <SectionList
                      emptyText="No isolated multi-account homes configured yet."
                      items={accounts.map((acc) => ({
                        id: acc.id,
                        title: `${acc.provider}: ${acc.label}`,
                        subtitle: acc.homeDir,
                        badge: acc.paused ? "Paused" : acc.isSystemDefault ? "Default" : "Active",
                      }))}
                    />
                  </div>
                ) : null}

                {activeTab === "rules" ? (
                  <div className="space-y-3">
                    <GlobalRulesSyncPanel transport={transport} onSynced={() => void loadActiveTab()} />
                    <SectionList
                      emptyText="No targets available."
                      items={RULE_TARGETS.map((target) => ({
                        id: target,
                        title: target,
                        subtitle: "Synced with symlink-safe conflict policy",
                        badge: "Target",
                      }))}
                    />
                  </div>
                ) : null}

                {activeTab === "memory" ? (
                  <div className="space-y-3">
                    <MemoryPageCreateForm transport={transport} onCreated={() => void searchMemory()} />
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void searchMemory();
                      }}
                      className="flex gap-2"
                    >
                      <input
                        type="text"
                        value={memoryQuery}
                        onChange={(e) => setMemoryQuery(e.target.value)}
                        placeholder="Search AI Memory wiki pages (e.g. architecture, deploy)..."
                        aria-label="Search AI Memory wiki"
                        className="flex-1 rounded-md border border-harpia-border bg-harpia-bg px-3 py-1.5 text-xs text-harpia-text placeholder:text-harpia-muted"
                      />
                      <button
                        type="submit"
                        disabled={memorySearching}
                        className="rounded-md bg-harpia-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-harpia-accent-hover disabled:opacity-50"
                      >
                        {memorySearching ? "Searching..." : "Search"}
                      </button>
                    </form>
                    <SectionList
                      emptyText={
                        memoryQuery.trim()
                          ? `No AI Memory wiki matches for "${memoryQuery.trim()}".`
                          : "Enter a search term to query the AI Memory wiki, or write pages with `harpia memory write`."
                      }
                      items={memoryHits.map((m) => ({
                        id: m.slug,
                        title: m.title,
                        subtitle: `${m.slug} - ${m.snippet}`,
                        badge: `score ${m.score}`,
                      }))}
                    />
                  </div>
                ) : null}

                {activeTab === "mcp" ? (
                  <div className="space-y-3">
                    <McpServerAddForm transport={transport} onCreated={() => void loadActiveTab()} />
                    <SectionList
                      emptyText="No host-wide MCP servers registered."
                      items={mcpServers.map((s) => ({
                        id: s.id,
                        title: s.name,
                        subtitle: s.command || s.url || s.transport,
                        badge: s.transport,
                      }))}
                    />
                  </div>
                ) : null}

                {activeTab === "vault" ? (
                  <div className="space-y-4">
                    <VaultQuickCreateForm transport={transport} onCreated={() => void loadActiveTab()} />
                    {vaultStatus ? (
                      <div className="grid gap-3 sm:grid-cols-3">
                        <MetricTile label="Sealing Posture" value={vaultStatus.posture} />
                        <MetricTile
                          label="OS Secret Shield"
                          value={vaultStatus.sandboxAvailable ? vaultStatus.sandboxEngine : "Unavailable"}
                        />
                        <MetricTile
                          label="Protected Items"
                          value={`${vaultStatus.secretCount} secrets / ${vaultStatus.cliProfileCount} CLI / ${vaultStatus.apiKeyCount} keys`}
                        />
                      </div>
                    ) : null}
                    <div className="space-y-2">
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-harpia-text">
                        <KeyRound className="h-3.5 w-3.5 text-harpia-accent" />
                        CLI Vault Profiles ({cliProfiles.length})
                      </h3>
                      <SectionList
                        emptyText="No CLI Vault profiles registered."
                        items={cliProfiles.map((c) => ({
                          id: c.id,
                          title: c.name,
                          subtitle: `exec=${c.executable}, env keys=${c.envKeys.length}`,
                          badge: c.provider,
                        }))}
                      />
                    </div>
                    <div className="space-y-2">
                      <h3 className="text-xs font-semibold text-harpia-text">
                        Scoped Secrets ({scopedSecrets.length}) &amp; API Keys ({apiKeys.length})
                      </h3>
                      <SectionList
                        emptyText="No sealed secrets stored yet. Values are never displayed in plaintext."
                        items={[
                          ...scopedSecrets.map((s) => ({
                            id: `sec:${s.id}`,
                            title: s.name,
                            subtitle: `scope=${s.scope}${s.projectId ? ` (${s.projectId})` : ""}`,
                            badge: "Sealed",
                          })),
                          ...apiKeys.map((k) => ({
                            id: `key:${k.id}`,
                            title: k.name,
                            subtitle: `hosts=${k.allowedHosts.join(", ") || "any"}`,
                            badge: "API Key",
                          })),
                        ]}
                      />
                    </div>
                  </div>
                ) : null}

                {activeTab === "general" ? (
                  <div className="space-y-4">
                    <p className="text-xs text-harpia-muted">
                      Disk footprint across active and archived workspaces.
                    </p>
                    {spaceReport ? (
                      <div className="grid gap-3 sm:grid-cols-3">
                        <MetricTile label="Total Tracked" value={formatBytes(spaceReport.totalBytes)} />
                        <MetricTile
                          label="Reclaimable (Archived)"
                          value={formatBytes(spaceReport.reclaimableBytes)}
                        />
                        <MetricTile
                          label="Workspaces Scanned"
                          value={String(spaceReport.items.length)}
                        />
                      </div>
                    ) : (
                      <div className="text-xs text-harpia-muted">No space report available.</div>
                    )}
                  </div>
                ) : null}

                {activeTab === "bots" ? (
                  <div className="space-y-3">
                    <BotCreateForm transport={transport} onCreated={() => void loadActiveTab()} />
                    <SectionList
                      emptyText="No autonomous Bots configured yet."
                      items={bots.map((b) => ({
                        id: b.id,
                        title: b.name,
                        subtitle: b.homePath,
                        badge: b.defaultAgentId,
                      }))}
                    />
                  </div>
                ) : null}

                {activeTab === "appearance" ? (
                  <div className="space-y-5">
                    <AppearanceThemeControls transport={transport} />
                    <div className="rounded-lg border border-harpia-border bg-harpia-bg p-4">
                      <h3 className="text-xs font-semibold text-harpia-text">App Shell Layout</h3>
                      <div className="mt-3 space-y-3 text-xs">
                        <label className="flex cursor-pointer items-center justify-between">
                          <span className="text-harpia-muted">Show Left App Rail</span>
                          <input
                            type="checkbox"
                            checked={appRailVisible}
                            onChange={(e) => onSetAppRailVisible(e.target.checked)}
                            className="accent-[#D9531E]"
                          />
                        </label>
                        <label className="flex cursor-pointer items-center justify-between">
                          <span className="text-harpia-muted">Show Projects Sidebar</span>
                          <input
                            type="checkbox"
                            checked={sidebarOpen}
                            onChange={(e) => onSetSidebarOpen(e.target.checked)}
                            className="accent-[#D9531E]"
                          />
                        </label>
                        <div className="flex items-center justify-between gap-4">
                          <span className="text-harpia-muted">
                            Sidebar Width ({sidebarWidth}px)
                          </span>
                          <input
                            type="range"
                            min={210}
                            max={420}
                            value={sidebarWidth}
                            onChange={(e) => onSetSidebarWidth(Number(e.target.value))}
                            aria-label="Sidebar width"
                            className="w-44 accent-[#D9531E]"
                          />
                        </div>
                        <div className="flex items-center justify-between gap-4">
                          <label htmlFor="harpia-locale-select" className="text-harpia-muted">
                            Interface Language
                          </label>
                          <select
                            id="harpia-locale-select"
                            value={locale}
                            onChange={(e) => onSetLocale(e.target.value as HarpiaLocale)}
                            className="rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1 text-xs text-harpia-text"
                          >
                            <option value="en">English</option>
                            <option value="pt-BR">Português (Brasil)</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-harpia-border bg-harpia-bg p-4">
                      <h3 className="text-xs font-semibold text-harpia-text">Status Bar Widgets</h3>
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        {(
                          [
                            ["channel", "Channel Badge"],
                            ["transport", "Transport Mode"],
                            ["git", "Git Branch & Dirty Count"],
                            ["terminals", "Live PTY Counter"],
                            ["vault", "Security Vault Posture"],
                            ["doctor", "Environment Doctor"],
                          ] as const
                        ).map(([key, label]) => (
                          <label
                            key={key}
                            className="flex cursor-pointer items-center justify-between rounded border border-harpia-border bg-harpia-surface px-3 py-2 text-xs text-harpia-text"
                          >
                            <span>{label}</span>
                            <input
                              type="checkbox"
                              checked={statusBarVisibility[key]}
                              onChange={() => onToggleStatusBarWidget(key)}
                              className="accent-[#D9531E]"
                            />
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                ) : null}

                {activeTab === "automations" ? (
                  <div className="space-y-3">
                    <AutomationCreateForm transport={transport} onCreated={() => void loadActiveTab()} />
                    <SectionList
                      emptyText="No scheduled automations configured."
                      items={automations.map((a) => ({
                        id: a.id,
                        title: a.name,
                        subtitle:
                          a.cronExpr ||
                          a.eventKind ||
                          (a.intervalSecs ? `Every ${a.intervalSecs}s` : a.scheduleKind),
                        badge: a.enabled ? "Enabled" : "Paused",
                      }))}
                    />
                  </div>
                ) : null}

                {activeTab === "connectors" ? (
                  <SectionList
                    emptyText="No issue tracker or WakaTime connectors configured."
                    items={connectors.map((c) => ({
                      id: c.id,
                      title: c.label,
                      subtitle: c.baseUrl || c.vaultSecretName,
                      badge: c.provider,
                    }))}
                  />
                ) : null}

                {activeTab === "browser" ? (
                  <div className="space-y-4">
                    {computerCaps ? (
                      <div className="grid gap-3 sm:grid-cols-3">
                        <MetricTile label="Platform" value={computerCaps.platform} />
                        <MetricTile
                          label="Accessibility"
                          value={computerCaps.accessibilityBackend}
                        />
                        <MetricTile
                          label="Password Guard"
                          value={computerCaps.passwordManagerGuard ? "Active (Fail-Closed)" : "Off"}
                        />
                      </div>
                    ) : null}
                    <div className="space-y-2">
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-harpia-text">
                        <Monitor className="h-3.5 w-3.5 text-harpia-accent" />
                        External Chromium Binaries ({browsers.length}) &amp; Active Sessions ({browserSessions.length})
                      </h3>
                      <SectionList
                        emptyText="No external Chromium/Chrome binary detected on PATH."
                        items={browsers.map((b) => ({
                          id: b.path,
                          title: b.name,
                          subtitle: b.path,
                          badge: "Chromium",
                        }))}
                      />
                    </div>
                    <div className="space-y-2">
                      <h3 className="text-xs font-semibold text-harpia-text">
                        Active Browser Sessions ({browserSessions.length})
                      </h3>
                      <SectionList
                        emptyText="No active isolated CDP browser sessions."
                        items={browserSessions.map((s) => ({
                          id: s.id,
                          title: s.currentUrl || s.id,
                          subtitle: `workspace=${s.workspaceId} (${s.profileKind})`,
                          badge: s.profileKind,
                        }))}
                      />
                    </div>
                  </div>
                ) : null}

                {activeTab === "remote" ? (
                  <div className="space-y-4">
                    <SshHostAddForm transport={transport} onCreated={() => void loadActiveTab()} />
                    <div className="space-y-2">
                      <h3 className="text-xs font-semibold text-harpia-text">
                        SSH Hosts ({sshHosts.length})
                      </h3>
                      <SectionList
                        emptyText="No SSH hosts configured."
                        items={sshHosts.map((h) => ({
                          id: h.id,
                          title: h.alias,
                          subtitle: `${h.username}@${h.hostname}:${h.port}`,
                          badge: h.pinnedFingerprintSha256 ? "Key Pinned" : "Unpinned",
                        }))}
                      />
                    </div>
                    <div className="space-y-2">
                      <h3 className="text-xs font-semibold text-harpia-text">
                        Paired Servers ({pairedServers.length}) &amp; VM Recipes ({vmRecipes.length})
                      </h3>
                      <SectionList
                        emptyText="No E2EE paired servers or VM recipes configured."
                        items={[
                          ...pairedServers.map((p) => ({
                            id: `pair:${p.id}`,
                            title: p.label,
                            subtitle: `fingerprint=${p.transcriptHashB64.slice(0, 16)}...`,
                            badge: p.role,
                          })),
                          ...vmRecipes.map((v) => ({
                            id: `vm:${v.id}`,
                            title: v.name,
                            subtitle: `${v.image} (${v.cpus} vCPU, ${v.memoryMb} MB)`,
                            badge: "VM Recipe",
                          })),
                        ]}
                      />
                    </div>
                  </div>
                ) : null}

                {activeTab === "plugins" ? (
                  <SectionList
                    emptyText="No plugins installed. Plugins require SHA-256 verification and explicit capability consent."
                    items={plugins.map((p) => ({
                      id: p.id,
                      title: `${p.name} v${p.version}`,
                      subtitle: `Capabilities: ${p.grantedCapabilities.join(", ") || "none"}`,
                      badge: p.revoked ? "Revoked" : p.enabled ? "Enabled" : "Disabled",
                    }))}
                  />
                ) : null}

                {activeTab === "shortcuts" ? (
                  <div className="space-y-2">
                    {SHORTCUT_LIST.map((s) => (
                      <div
                        key={s.action}
                        className="flex items-center justify-between rounded-lg border border-harpia-border bg-harpia-bg px-3.5 py-2.5 text-xs"
                      >
                        <span className="text-harpia-text">{s.action}</span>
                        <kbd className="rounded border border-harpia-border bg-harpia-surface px-2 py-0.5 font-mono text-[11px] text-harpia-muted">
                          {s.keys}
                        </kbd>
                      </div>
                    ))}
                  </div>
                ) : null}

                {activeTab === "doctor" ? (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-xs text-harpia-muted">
                          Probes local runtime isolation, Git/Ripgrep binaries, OS Secret Shield,
                          installed agents, Chromium binaries, and Computer Use backends.
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={exportingBundle}
                        onClick={() => void exportBundle()}
                        className="inline-flex items-center gap-1.5 rounded-md bg-harpia-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-harpia-accent-hover disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {exportingBundle ? "Exporting..." : "Export Redacted Bundle"}
                      </button>
                    </div>

                    {doctorReport ? (
                      <div className="space-y-2">
                        {doctorReport.checks.map((check) => (
                          <div
                            key={check.id}
                            className="flex items-start justify-between gap-3 rounded-lg border border-harpia-border bg-harpia-bg px-3.5 py-2.5"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                {check.status === "ok" ? (
                                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                                ) : check.status === "warn" ? (
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                                ) : (
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
                                )}
                                <span className="text-xs font-semibold text-harpia-text">
                                  {check.title}
                                </span>
                              </div>
                              <div className="mt-1 font-mono text-[11px] text-harpia-muted">
                                {check.detail}
                              </div>
                              {check.remediation ? (
                                <div className="mt-1 text-[11px] text-amber-300">
                                  {check.remediation}
                                </div>
                              ) : null}
                            </div>
                            <span className="shrink-0 rounded bg-harpia-elevated px-1.5 py-0.5 font-mono text-[10px] uppercase text-harpia-muted">
                              {check.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {bundleResult ? (
                      <div className="rounded-lg border border-harpia-border bg-harpia-bg p-3">
                        <div className="mb-2 flex items-center justify-between text-xs">
                          <span className="font-semibold text-harpia-text">
                            Redacted Diagnostic Bundle ({bundleResult.redactedFieldCount} fields redacted)
                          </span>
                          <button
                            type="button"
                            onClick={() => void copyBundle()}
                            className="inline-flex items-center gap-1 rounded border border-harpia-border bg-harpia-elevated px-2 py-1 text-[11px] text-harpia-text hover:border-harpia-accent/60"
                          >
                            <Copy className="h-3 w-3" />
                            {copiedBundle ? "Copied" : "Copy JSON"}
                          </button>
                        </div>
                        <pre className="max-h-56 overflow-auto font-mono text-[11px] text-harpia-muted">
                          {bundleResult.summaryJson}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {activeTab === "licenses" ? (
                  <pre className="whitespace-pre-wrap rounded-lg border border-harpia-border bg-harpia-bg p-4 font-mono text-xs leading-relaxed text-harpia-muted">
                    {thirdPartyLicensesText ??
                      "See THIRD_PARTY_LICENSES.md in the Harpia Studio repository."}
                  </pre>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function MetricTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-harpia-border bg-harpia-bg px-3 py-2.5">
      <div className="text-[10px] uppercase tracking-wider text-harpia-muted">{label}</div>
      <div className="harpia-tabular mt-1 truncate font-mono text-xs font-semibold text-harpia-text" title={value}>
        {value}
      </div>
    </div>
  );
}

function SectionList({
  emptyText,
  items,
}: {
  emptyText: string;
  items: { id: string; title: string; subtitle: string; badge: string }[];
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-harpia-border px-4 py-8 text-center text-xs text-harpia-muted">
        {emptyText}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {items.map((item) => (
        <div
          key={item.id}
          className="flex items-center justify-between gap-3 rounded-lg border border-harpia-border bg-harpia-bg px-3.5 py-2.5"
        >
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-harpia-text">{item.title}</div>
            <div className="truncate font-mono text-[11px] text-harpia-muted">{item.subtitle}</div>
          </div>
          <span className="shrink-0 rounded bg-harpia-elevated px-2 py-0.5 font-mono text-[10px] text-harpia-muted">
            {item.badge}
          </span>
        </div>
      ))}
    </div>
  );
}
