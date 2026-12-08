import React, { useCallback, useEffect, useState } from "react";
import {
  Blocks,
  BookOpen,
  Bot,
  CheckSquare,
  Play,
  QrCode,
  RefreshCw,
  Smartphone,
  Sparkles,
  Workflow,
} from "lucide-react";
import type {
  AutomationSpec,
  BotProfile,
  HarpiaTransport,
  MemorySearchHit,
  PairedServerRecord,
  PluginRecord,
  SkillManifest,
  TrackerWorkspaceConfig,
} from "@harpia/protocol";
import {
  AutomationCreateForm,
  BotCreateForm,
  MemoryPageCreateForm,
} from "../settings/SettingsCrudPanels";
import { toast } from "../ui";

function RailPageFrame({
  title,
  icon,
  actions,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 text-xs">
      <div className="flex items-center justify-between border-b border-[var(--border)] pb-3">
        <h1 className="flex items-center gap-2 text-base font-semibold text-[var(--foreground)]">
          <span className="text-[var(--color-harpia-accent)]">{icon}</span>
          {title}
        </h1>
        <div className="flex items-center gap-2">{actions}</div>
      </div>
      {children}
    </div>
  );
}

export function TasksRailPage({ transport }: { transport: HarpiaTransport }) {
  const [configs, setConfigs] = useState<TrackerWorkspaceConfig[]>([]);
  const load = useCallback(async () => {
    try {
      setConfigs(await transport.call<TrackerWorkspaceConfig[]>("connector.tracker.list", null));
    } catch {
      // Ignore
    }
  }, [transport]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <RailPageFrame
      title="Unified Tasks & Trackers"
      icon={<CheckSquare className="h-4 w-4" />}
      actions={
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2.5 py-1 hover:bg-[var(--muted)]"
        >
          <RefreshCw className="h-3 w-3" />
          Refresh
        </button>
      }
    >
      {configs.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-6 text-center text-[var(--muted-foreground)]">
          No GitHub, GitLab, Linear or Jira tracker workspaces configured yet.
        </div>
      ) : (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {configs.map((c) => (
            <div key={c.id} className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold">{c.label}</span>
                <span className="rounded bg-[var(--muted)] px-1.5 py-0.5 font-mono text-[10px]">
                  {c.provider}
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-[var(--muted-foreground)]">
                {c.baseUrl}
              </div>
            </div>
          ))}
        </div>
      )}
    </RailPageFrame>
  );
}

export function AutomationsRailPage({ transport }: { transport: HarpiaTransport }) {
  const [list, setList] = useState<AutomationSpec[]>([]);
  const load = useCallback(async () => {
    try {
      setList(await transport.call<AutomationSpec[]>("automation.list", null));
    } catch {
      // Ignore
    }
  }, [transport]);
  useEffect(() => {
    void load();
  }, [load]);

  const runTick = async () => {
    try {
      await transport.call("automation.tick", {});
      toast.success("Automation tick evaluated");
      await load();
    } catch (err) {
      toast.error("Tick failed", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <RailPageFrame
      title="Scheduled Automations"
      icon={<Workflow className="h-4 w-4" />}
      actions={
        <button
          type="button"
          onClick={() => void runTick()}
          className="inline-flex items-center gap-1 rounded-md bg-[var(--color-harpia-accent)] px-3 py-1 font-medium text-white hover:bg-[var(--color-harpia-accent-hover)]"
        >
          <Play className="h-3 w-3" />
          Evaluate Due Runs
        </button>
      }
    >
      <AutomationCreateForm transport={transport} onCreated={() => void load()} />
      <div className="grid gap-2">
        {list.map((a) => (
          <div
            key={a.id}
            className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--card)] p-3"
          >
            <div>
              <div className="font-semibold">{a.name}</div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--muted-foreground)]">
                {a.cronExpr || a.eventKind || a.scheduleKind}
              </div>
            </div>
            <span className="rounded bg-[var(--muted)] px-2 py-0.5 text-[10px]">
              {a.enabled ? "Enabled" : "Paused"}
            </span>
          </div>
        ))}
      </div>
    </RailPageFrame>
  );
}

export function SkillsRailPage({ transport }: { transport: HarpiaTransport }) {
  const [skills, setSkills] = useState<SkillManifest[]>([]);
  const load = useCallback(async () => {
    try {
      setSkills(await transport.call<SkillManifest[]>("skills.list", null));
    } catch {
      // Ignore
    }
  }, [transport]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <RailPageFrame title="Installed Skills" icon={<Sparkles className="h-4 w-4" />}>
      {skills.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-6 text-center text-[var(--muted-foreground)]">
          No skills installed yet. Use `harpia skills install` to install verified skill trees.
        </div>
      ) : (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {skills.map((s) => (
            <div key={s.name} className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3.5">
              <div className="font-semibold">{s.name}</div>
              <div className="mt-1 font-mono text-[10px] text-[var(--muted-foreground)]">
                sha256: {s.treeSha256.slice(0, 16)}...
              </div>
            </div>
          ))}
        </div>
      )}
    </RailPageFrame>
  );
}

export function AiMemoryRailPage({ transport }: { transport: HarpiaTransport }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<MemorySearchHit[]>([]);

  const search = useCallback(async () => {
    try {
      setHits(
        await transport.call<MemorySearchHit[]>("memory.search", {
          query: query.trim() || "a",
          projectId: null,
        })
      );
    } catch {
      // Ignore
    }
  }, [query, transport]);

  useEffect(() => {
    void search();
  }, [search]);

  return (
    <RailPageFrame title="AI Memory Wiki" icon={<BookOpen className="h-4 w-4" />}>
      <MemoryPageCreateForm transport={transport} onCreated={() => void search()} />
      <div className="flex gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search memory wiki..."
          className="flex-1 rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-3 py-1.5"
        />
        <button
          type="button"
          onClick={() => void search()}
          className="rounded-md border border-[var(--border)] px-3 py-1.5 hover:bg-[var(--muted)]"
        >
          Search
        </button>
      </div>
      <div className="grid gap-2">
        {hits.map((h) => (
          <div key={h.slug} className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3">
            <div className="flex items-center justify-between">
              <span className="font-semibold">{h.title}</span>
              <span className="font-mono text-[10px] text-[var(--muted-foreground)]">{h.slug}</span>
            </div>
            <p className="mt-1 text-[11px] text-[var(--muted-foreground)]">{h.snippet}</p>
          </div>
        ))}
      </div>
    </RailPageFrame>
  );
}

export function PluginsRailPage({ transport }: { transport: HarpiaTransport }) {
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const load = useCallback(async () => {
    try {
      setPlugins(await transport.call<PluginRecord[]>("plugin.list", null));
    } catch {
      // Ignore
    }
  }, [transport]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <RailPageFrame title="Plugins & Extensions" icon={<Blocks className="h-4 w-4" />}>
      {plugins.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-6 text-center text-[var(--muted-foreground)]">
          No plugins installed yet.
        </div>
      ) : (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {plugins.map((p) => (
            <div key={p.id} className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold">{p.name}</span>
                <span className="font-mono text-[10px] text-[var(--muted-foreground)]">
                  v{p.version}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[var(--muted-foreground)]">
                Capabilities: {p.grantedCapabilities.join(", ") || "none"}
              </div>
            </div>
          ))}
        </div>
      )}
    </RailPageFrame>
  );
}

export function MobilePairingRailPage({ transport }: { transport: HarpiaTransport }) {
  const [paired, setPaired] = useState<PairedServerRecord[]>([]);
  const [bots, setBots] = useState<BotProfile[]>([]);

  const load = useCallback(async () => {
    try {
      const [p, b] = await Promise.all([
        transport.call<PairedServerRecord[]>("remote.pair.list", null),
        transport.call<BotProfile[]>("bot.list", null),
      ]);
      setPaired(p);
      setBots(b);
    } catch {
      // Ignore
    }
  }, [transport]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <RailPageFrame title="Mobile & Paired Devices" icon={<Smartphone className="h-4 w-4" />}>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--card)] p-4">
          <div className="flex items-center gap-2 font-semibold">
            <QrCode className="h-4 w-4 text-[var(--color-harpia-accent)]" />
            Paired Devices ({paired.length})
          </div>
          {paired.length === 0 ? (
            <p className="text-[var(--muted-foreground)]">
              No mobile or remote peers paired yet. Generate an E2EE pairing invite from `harpia pair invite`.
            </p>
          ) : (
            paired.map((dev) => (
              <div
                key={dev.id}
                className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--background)] p-2.5"
              >
                <div>
                  <div className="font-medium">{dev.label}</div>
                  <div className="font-mono text-[10px] text-[var(--muted-foreground)]">
                    {dev.role} - {dev.transcriptHashB64.slice(0, 14)}...
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="flex flex-col gap-2 rounded-xl border border-[var(--border)] bg-[var(--card)] p-4">
          <div className="flex items-center gap-2 font-semibold">
            <Bot className="h-4 w-4 text-[var(--color-harpia-accent)]" />
            Autonomous Bots ({bots.length})
          </div>
          <BotCreateForm transport={transport} onCreated={() => void load()} />
          {bots.map((b) => (
            <div
              key={b.id}
              className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--background)] p-2"
            >
              <span className="font-medium">{b.name}</span>
              <span className="font-mono text-[10px] text-[var(--muted-foreground)]">
                {b.defaultAgentId}
              </span>
            </div>
          ))}
        </div>
      </div>
    </RailPageFrame>
  );
}
