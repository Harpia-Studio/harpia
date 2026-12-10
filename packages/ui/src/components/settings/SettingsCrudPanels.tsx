import React, { useState } from "react";
import type { HarpiaTransport } from "@harpia/protocol";
import { Select, Slider, Switch, ToggleGroup, toast } from "../ui";
import { useAppearanceStore } from "../../store/slices/appearanceSlice";
import type { ThemeLook, ThemeMode } from "../../appearance/themeEngine";

export function AppearanceThemeControls({ transport }: { transport: HarpiaTransport }) {
  const prefs = useAppearanceStore((s) => s.preferences);
  const setThemeMode = useAppearanceStore((s) => s.setThemeMode);
  const setThemeLook = useAppearanceStore((s) => s.setThemeLook);
  const setZoomPercent = useAppearanceStore((s) => s.setZoomPercent);
  const setReduceEffects = useAppearanceStore((s) => s.setReduceEffects);
  const setSidebarTint = useAppearanceStore((s) => s.setSidebarTint);

  return (
    <div className="space-y-3 rounded-lg border border-harpia-border bg-harpia-bg p-3.5 text-xs">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-harpia-muted">
        Theme, Look & Display
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Color Mode</span>
        <ToggleGroup
          value={prefs.themeMode}
          onValueChange={(v) => setThemeMode(v as ThemeMode, transport)}
          options={[
            { value: "dark", label: "Dark" },
            { value: "light", label: "Light" },
            { value: "system", label: "System" },
          ]}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Visual Look</span>
        <ToggleGroup
          value={prefs.themeLook}
          onValueChange={(v) => setThemeLook(v as ThemeLook, transport)}
          options={[
            { value: "harpia-charcoal", label: "Charcoal" },
            { value: "midnight-slate", label: "Slate" },
            { value: "obsidian-mono", label: "Obsidian" },
            { value: "daylight-paper", label: "Paper" },
          ]}
        />
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <span>Interface Zoom</span>
          <span className="harpia-tabular font-mono text-[11px]">{prefs.zoomPercent}%</span>
        </div>
        <Slider
          min={75}
          max={150}
          step={5}
          value={prefs.zoomPercent}
          onValueChange={(v) => setZoomPercent(v, transport)}
          ariaLabel="Interface Zoom"
        />
      </div>

      <div className="flex items-center justify-between">
        <span>Subtle accent sidebar tint</span>
        <Switch
          checked={prefs.sidebarTint}
          onCheckedChange={(v) => setSidebarTint(v, transport)}
          label="Sidebar tint"
        />
      </div>

      <div className="flex items-center justify-between">
        <span>Reduce visual effects and animations</span>
        <Switch
          checked={prefs.reduceEffects}
          onCheckedChange={(v) => setReduceEffects(v, transport)}
          label="Reduce visual effects"
        />
      </div>
    </div>
  );
}

export function AccountCreateForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [providerId, setProviderId] = useState("claude");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!label.trim()) return;
    setBusy(true);
    try {
      await transport.call("account.add", {
        providerId,
        label: label.trim(),
        homeDir: null,
      });
      setLabel("");
      toast.success("Provider account added", `${providerId} / ${label.trim()}`);
      onCreated();
    } catch (err) {
      toast.error("Failed to add account", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <Select
        value={providerId}
        onValueChange={setProviderId}
        options={[
          { value: "claude", label: "Claude" },
          { value: "codex", label: "Codex" },
          { value: "gemini", label: "Gemini" },
          { value: "cursor", label: "Cursor" },
          { value: "grok", label: "Grok" },
        ]}
      />
      <input
        type="text"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        placeholder="Account label (e.g. Work Pro)"
        className="min-w-[160px] flex-1 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
      />
      <button
        type="submit"
        disabled={busy || !label.trim()}
        className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
      >
        {busy ? "Adding..." : "Add Account"}
      </button>
    </form>
  );
}

export function GlobalRulesSyncPanel({
  transport,
  onSynced,
}: {
  transport: HarpiaTransport;
  onSynced: () => void;
}) {
  const [content, setContent] = useState(
    "# Harpia Studio Global Rules\n\n- Keep changes minimal, typed, and tested.\n"
  );
  const [busy, setBusy] = useState(false);

  const sync = async () => {
    setBusy(true);
    try {
      await transport.call("rules.sync", {
        canonicalContent: content,
        forceOverwrite: false,
      });
      toast.success("Global rules synced");
      onSynced();
    } catch (err) {
      toast.error("Rules sync failed", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs">
      <div className="font-medium">Canonical AGENTS.md Content</div>
      <textarea
        rows={4}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        className="w-full rounded-md border border-harpia-border bg-harpia-surface p-2 font-mono text-[11px]"
      />
      <div className="flex justify-end">
        <button
          type="button"
          disabled={busy}
          onClick={() => void sync()}
          className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
        >
          {busy ? "Syncing..." : "Sync Global Rules"}
        </button>
      </div>
    </div>
  );
}

export function MemoryPageCreateForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!slug.trim() || !title.trim()) return;
    setBusy(true);
    try {
      await transport.call("memory.write", {
        slug: slug.trim(),
        title: title.trim(),
        content: body,
        projectId: null,
        tags: [],
      });
      setSlug("");
      setTitle("");
      setBody("");
      toast.success("Memory page saved", title.trim());
      onCreated();
    } catch (err) {
      toast.error("Failed to save memory page", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void save(e)}
      className="space-y-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <div className="font-medium">Write Wiki Memory Page</div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <input
          type="text"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          placeholder="slug (e.g. architecture-notes)"
          className="rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
        />
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Page title"
          className="rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
        />
      </div>
      <textarea
        rows={3}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="Markdown content..."
        className="w-full rounded-md border border-harpia-border bg-harpia-surface p-2 font-mono text-[11px]"
      />
      <div className="flex justify-end">
        <button
          type="submit"
          disabled={busy || !slug.trim() || !title.trim()}
          className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
        >
          {busy ? "Saving..." : "Save Memory Page"}
        </button>
      </div>
    </form>
  );
}

export function McpServerAddForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !command.trim()) return;
    setBusy(true);
    try {
      await transport.call("mcp.server.add", {
        name: name.trim(),
        transport: "stdio",
        command: command.trim(),
        args: [],
        url: null,
        envRefs: {},
      });
      setName("");
      setCommand("");
      toast.success("MCP server registered", name.trim());
      onCreated();
    } catch (err) {
      toast.error("Failed to add MCP server", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Server name (e.g. filesystem)"
        className="w-40 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
      />
      <input
        type="text"
        value={command}
        onChange={(e) => setCommand(e.target.value)}
        placeholder="Command (e.g. npx -y @modelcontextprotocol/server-filesystem)"
        className="min-w-[180px] flex-1 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
      />
      <button
        type="submit"
        disabled={busy || !name.trim() || !command.trim()}
        className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
      >
        {busy ? "Adding..." : "Add MCP"}
      </button>
    </form>
  );
}

export function VaultQuickCreateForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretName.trim() || !secretValue.trim()) return;
    setBusy(true);
    try {
      await transport.call("vault.secret.set", {
        name: secretName.trim(),
        scope: "global",
        projectId: null,
        folderScope: null,
        stage: "runtime",
        exposure: "sealed",
        binding: "host-vault",
        value: secretValue,
        externalRef: null,
      });
      setSecretName("");
      setSecretValue("");
      toast.success("Sealed secret stored", secretName.trim());
      onCreated();
    } catch (err) {
      toast.error("Failed to store secret", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <input
        type="text"
        value={secretName}
        onChange={(e) => setSecretName(e.target.value)}
        placeholder="ENV_VAR_NAME"
        className="w-40 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
      />
      <input
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        value={secretValue}
        onChange={(e) => setSecretValue(e.target.value)}
        placeholder="Secret value (sealed in vault)"
        className="min-w-[160px] flex-1 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
      />
      <button
        type="submit"
        disabled={busy || !secretName.trim() || !secretValue.trim()}
        className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
      >
        {busy ? "Sealing..." : "Seal Secret"}
      </button>
    </form>
  );
}

export function BotCreateForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !slug.trim()) return;
    setBusy(true);
    try {
      await transport.call("bot.create", {
        name: name.trim(),
        slug: slug.trim(),
        description: "Autonomous Harpia Bot",
        defaultAgentId: "claude",
      });
      setName("");
      setSlug("");
      toast.success("Bot created", name.trim());
      onCreated();
    } catch (err) {
      toast.error("Failed to create bot", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Bot name (e.g. Triage Bot)"
        className="w-44 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
      />
      <input
        type="text"
        value={slug}
        onChange={(e) => setSlug(e.target.value)}
        placeholder="slug (e.g. triage-bot)"
        className="w-40 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
      />
      <button
        type="submit"
        disabled={busy || !name.trim() || !slug.trim()}
        className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
      >
        {busy ? "Creating..." : "Create Bot"}
      </button>
    </form>
  );
}

export function AutomationCreateForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 * * * *");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    setBusy(true);
    try {
      await transport.call("automation.create", {
        name: name.trim(),
        scheduleCron: cron.trim() || null,
        eventKind: null,
        prompt: prompt.trim(),
        workspaceId: null,
        agentId: "claude",
        once: false,
      });
      setName("");
      setPrompt("");
      toast.success("Automation scheduled", name.trim());
      onCreated();
    } catch (err) {
      toast.error("Failed to create automation", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="space-y-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <div className="flex flex-wrap gap-2">
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Automation name"
          className="min-w-[150px] flex-1 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
        />
        <input
          type="text"
          value={cron}
          onChange={(e) => setCron(e.target.value)}
          placeholder="0 * * * *"
          className="w-32 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
        />
      </div>
      <div className="flex gap-2">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Task prompt to execute..."
          className="flex-1 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
        />
        <button
          type="submit"
          disabled={busy || !name.trim() || !prompt.trim()}
          className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
        >
          {busy ? "Saving..." : "Add Automation"}
        </button>
      </div>
    </form>
  );
}

export function SshHostAddForm({
  transport,
  onCreated,
}: {
  transport: HarpiaTransport;
  onCreated: () => void;
}) {
  const [label, setLabel] = useState("");
  const [host, setHost] = useState("");
  const [user, setUser] = useState("ubuntu");
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!label.trim() || !host.trim()) return;
    setBusy(true);
    try {
      await transport.call("remote.ssh.add", {
        label: label.trim(),
        host: host.trim(),
        port: 22,
        username: user.trim() || "root",
        identityFile: null,
      });
      setLabel("");
      setHost("");
      toast.success("SSH host saved", host.trim());
      onCreated();
    } catch (err) {
      toast.error("Failed to add SSH host", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-harpia-border bg-harpia-bg p-3 text-xs"
    >
      <input
        type="text"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        placeholder="Label (e.g. prod-box)"
        className="w-32 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 text-xs"
      />
      <input
        type="text"
        value={user}
        onChange={(e) => setUser(e.target.value)}
        placeholder="user"
        className="w-24 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
      />
      <input
        type="text"
        value={host}
        onChange={(e) => setHost(e.target.value)}
        placeholder="hostname or IP"
        className="min-w-[140px] flex-1 rounded-md border border-harpia-border bg-harpia-surface px-2.5 py-1.5 font-mono text-xs"
      />
      <button
        type="submit"
        disabled={busy || !label.trim() || !host.trim()}
        className="rounded-md bg-harpia-accent px-3 py-1.5 font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-40"
      >
        {busy ? "Adding..." : "Add SSH Host"}
      </button>
    </form>
  );
}
