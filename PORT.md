# Harpia Studio - Plano de Port 100% Completo do Orca (`PORT.md`)

> **Objetivo:** Atingir **100% de paridade funcional, estrutural e visual** entre o **Orca** (`/home/jpster/repos/orca`, branch `pster-main`) e o **Harpia Studio** (`/home/jpster/repos/harpia`), incluindo a clonagem integral da UI do Orca sobre o `HarpiaTransport` (Desktop Tauri v2 + Web + Mobile) e a implementacao viva de todos os runtimes em Rust.
>
> **Auditoria realizada em:** 2026-12-08 por 8 auditores paralelos cobrindo 100% do codigo-fonte do Orca vs. Harpia Studio (commit base `a06519c`).

---

## 1. Diagnostico Real (Sem Atalhos)

O `BACKLOG.md` fechou a **arquitetura fundacional** (Milestones 0 a 11 + 4 Waves): monorepo Rust + Tauri v2, `ts-rs` codegen (~240 tipos), SQLite WAL com backups/quarantine, `HarpiaTransport` (Tauri + WS), `harpia-pty` base, schemas/validadores/politicas de Vault/Agents/Orchestration/Bots/Automations/Remote/CDP, shell inicial e Trust Pyramid.

Porem, para um **port 100% real (feature por feature + clone completo da UI do Orca)**, a auditoria revelou a diferenca exata entre o que existe hoje e o Orca completo:

| Dominio | O que ja existe no Harpia (Fundacao) | O que falta para 100% (Paridade Real) | Esforco |
| :--- | :--- | :--- | :--- |
| **1. UI Shell, Nav, Sidebar, Tabs, Settings, Store & Multi-Window** | `HarpiaApp.tsx`, 6 componentes, 1 store Zustand, 4 primitivas, 8 tokens CSS dark, 17 abas Settings (15 read-only) | Clone completo do chrome `[data-shell-card]`, AppRail completo, Left Sidebar (Bots/Agents/virtualizacao/filtros/drag-drop), Right Sidebar, Tab Groups + Split Tree, New Workspace Wizard, Onboarding/Tours, ~45 primitivas Radix/shadcn, tema light/dark/system, Settings full-page interativa (~40 secoes + search), `popout.html`, `space.html`, Store modular persistente, `react-i18next` | **XL** |
| **2. UI Native Chat, Terminal, Editor, Diff, Source Control, Browser & Emulator** | MVPs compactos (`AgentChatWorkbench`, `TerminalWorkbench`, `CodeAndDiffWorkbench`, `RichDiffAndConflictView`, `DocumentAndMediaViewers`) | `comment-markdown` (GFM/KaTeX/Mermaid), Timeline rica (ToolRuns/DiffCards/Subagents/Approvals/UsageRing), Rich Composer (`@`/`/`/attachments/quotes/queue), Monaco Editor + File Explorer recursivo + `QuickOpen` + PDF/Mermaid/Notebook/Media viewers, CombinedDiff + diff threads persistentes, Source Control completo, Terminal search/menus/quick-commands/floating/standalone/SSH, Browser Pane, Emulator Pane, Dictation UI, Session Search UI, ArtifactsPage | **XL** |
| **3. UI Integrations, Automations, Bots, Orchestration, Plugins, Skills, AI Memory, SSH/WSL/Mobile** | Listas read-only no `SettingsModal` + resolucao de gates no `AgentDashboard` | RailPages e modais completos para Automations, Bots (Home/Group Chat/Items/Settings/Connectors/Avatars), Orchestration DAG/Workers, Plugins Marketplace + Declarative/Iframe host, Skills, AI Memory Wiki, TaskPage (GitHub/GitLab/Linear/Jira), PullRequestPage, GitHub Projects v2, SSH/WSL/Mobile Pairing UIs | **XL** |
| **4. Core Backend (Workspaces, Git, FS, PTY, Persistence, Desktop Native, Diagnostics)** | Worktree CRUD/cleanup, ripgrep, SQLite WAL, `environment-doctor`, git basico, PTY local, `watcher.rs`/`daemon.rs`/`proxy.rs` (alguns nao plugados) | Plug `NativeFileWatcher` em push events, FS CRUD completo, `editor.format`, git remoto/rebase/discard/submodules/clone, iniciar PTY daemon + Windows Named Pipe + ConPTY Job Object, macOS/Windows `process_inspect` & ports, iniciar `LocalhostWorktreeLabelProxy`, Tauri multi-window/menu/tray/dock/power/clipboard/notifications/single-instance/deep-links, Crashpad/Hang Watchdog, `tracing` rotating logs, `tauri-plugin-updater` real, stats/telemetry/link-preview/notebook/WakaTime CLI | **XL** |
| **5. Agents, 30+ Providers, Native Chat Runtime, Accounts, Usage, Speech, Extensions & MCP** | Catalogo estatico (15 agentes), SQLite journal (`chat.send` so grava linha), `agent.launch` em PTY cru, catalogo estatico de 22 ACP, parsers isolados | `provider-process` + `provider-relay`, ACP JSON-RPC 2.0 client + shared server pool + 22 dialetos vivos, drivers Claude `stream-json` / Codex `app-server` / Pi `jsonl-rpc`, +18 providers faltantes, `chat.send` vivo com streaming/steering/compaction/transcript adoption, `managed-agent-cli`, `agent-hooks` HTTP server + instaladores + OSC 7501, OAuth/keychain multi-account, `usage` background scanner + `rate-limits` poller (13 providers), Whisper/VAD + OpenAI STT, `text-generation`, Global Rules reais, Skills multi-root, Plugin Worker runtime, MCP stdio/HTTP bridge + config merge real | **XL** |
| **6. Vault, Keychains, Sandbox, Integrations, Automations, Bots & Orchestration** | `host-master.key` em arquivo, `cli-vault` env-only, `shield` string builders, SQLite caches/schemas para trackers/automations/bots/orchestration (sem loops vivos) | macOS Keychain / Windows DPAPI / Linux Secret Service R/W, `aws secretsmanager` + `op inject` vivos + injecao em `agent.launch`, `EphemeralRamBundle` plugado no `CliVaultStore`, HTTP reverse-proxy loopback real p/ API Keys, execucao real em `bwrap`/`sandbox-exec` + `PreToolUse`, `ai-vault-search` FTS5/BM25, clients HTTP/GraphQL/OAuth vivos (GitHub/GitLab/Bitbucket/AzDO/Gitea/Linear/Jira/Google/Composio), Webhooks ingress, Automations scheduler + dispatcher vivo, Bots Look Around + nightly tidy-up + Group fan-out, Orchestration Coordinator loop + Worker launcher + Cross-machine federation | **XL** |
| **7. Remote, SSH, WSL, Server/Daemon, Browser/CDP, Emulator, Computer Use, Native OS & CLI** | `harpia-server` loopback-only, tabelas SQLite + validadores p/ SSH/WSL/VM/Pair/Browser/Emulator/Computer, 36 grupos CLI basicos | `harpia-server` non-loopback + TLS/E2EE + network source & role middleware + `--supervise` + systemd/launchd, `orcad` remote deploy/update/rollback, SSH vivo (ControlMaster/russh + tunnels + SFTP), WSL vivo + `wsl-guest` relay, Ephemeral VM driver, Chromium/CDP live proxy + ~45 ops + screencast + browser passwords, Android `adb`/`scrcpy` + iOS `simctl`/`serve-sim`, Computer Use nativo macOS/Linux/Windows, 18+ modulos nativos OS, ~130 subcomandos CLI faltantes | **XL** |
| **8. Mobile App, Cloud, Skills/Resources, Web Client & Desktop Bridge** | `apps/web` loopback-only, icons de canal, `TauriTransport` request/response (2 comandos) | `HarpiaTransport` push streaming (Tauri events + WS binary channel subs), `apps/web` pairing + E2EE + capability gating, preloads de browser-guest / MV3 extensions / plugin-frame-guest, 12 bundled skills + guides + stubs + `resources/plugins` SDK + themes + sounds + feature-wall + `kernel-bridge.py`, `cloud/` (Relay/Edge/Ingress/Fence/Push/Connector-Wake), `mobile/` Expo/RN app completo | **XL** |

---

## 2. Estrategia Recomendada de Execucao

1. **Reaproveitar/Clonar a UI do Orca diretamente sobre `HarpiaTransport`:**
   - Em vez de reescrever telas simplificadas, portar os componentes, estilos, tokens, primitivas Radix/shadcn e slices do Orca (`/home/jpster/repos/orca/src/renderer/src/*`) para `packages/ui/src/`, trocando `window.api.*` por um adaptador tipado `HarpiaApi` apoiado em `HarpiaTransport` (request/response + push event streams + binary channels) e rebranding 100% para **Harpia Studio** (`#0F1115`, `#D9531E`, sem referencias visiveis ao Orca fora de `THIRD_PARTY_LICENSES.md`).
2. **Dar vida real a cada subsistema Rust:**
   - Eliminar todos os stubs/metadata-only transformando cada store SQLite ja existente em runtime vivo (servidores HTTP/WS/CDP/MCP/Hooks, loops Tokio de scheduler/coordinator/bots, drivers de processos de agentes, clientes HTTP `reqwest` para forges/trackers, bridges OS nativos).
3. **Qualidade continua (End-of-Milestone Quality Loop):**
   - Cada Fase (`P0` a `P12`) passa por 3 rodadas de revisao `pro`, `pnpm verify`, `sh scripts/lint/run.sh check` (zero em-dashes, delta 0 no Trust Pyramid), testes E2E/integracao reais, atualizacao deste `PORT.md` e commit local limpo.

---

## 3. Checklist Completo de Port 100% (Fases P0 a P12)

---

### Fase P0 - Transport Push Streaming, Store Modular, Primitivas UI & Sistema de Temas do Orca

**Objetivo:** Criar a base exata para clonar 100% da UI do Orca sem atrito, com streaming push real no Desktop e Web.

- [x] **P0.1 - `HarpiaTransport` Push Events & Binary Channel Subscriptions (`packages/protocol`, `apps/desktop/src-tauri`, `crates/harpia-server`)** `[M]`
  - Adicionar `subscribe(topic, handler)` e `subscribeBinary(channelId, handler)` em `HarpiaTransport`.
  - No `TauriTransport` (`apps/desktop/src-tauri/src/lib.rs`), emitir eventos Tauri (`app.emit`) para PTY output, PTY exit, file watcher, chat streaming deltas, orchestration/bot updates, updater status, relay status, keybindings e layout changes.
  - No `WebSocketTransport`, registrar assinantes persistentes por `channelId` (sem limitar a `pendingBinaryByChannel` de echo).
  - Criar camada adaptadora `packages/ui/src/api/harpiaApi.ts` mapeando todos os namespaces necessarios pela UI clonada do Orca sobre `HarpiaTransport`.
- [x] **P0.2 - Biblioteca Completa de Primitivas UI Radix/shadcn (`packages/ui/src/components/ui/`)** `[L]`
  - Portar ~45 primitivas do Orca (`src/renderer/src/components/ui/*`): `Dialog` (focus trap + camadas empilhaveis), `Sheet` (non-modal drawer), `DropdownMenu`, `ContextMenu`, `Popover`, `HoverCard`, `Tooltip`, `Sonner` Toaster, `Select`, `Switch`, `Checkbox`, `RadioGroup`, `Slider`, `Textarea`, `Tabs`, `Accordion`, `Collapsible`, `Toggle`, `ToggleGroup`, `ScrollArea`, `Separator`, `Progress`, `ColorPicker`, `RepoMultiCombobox`, `Command` (`cmdk`), `VirtualizedList`, `ShortcutKeyCombo`, `ButtonKeyHint`, `LoadingSpinner`, `TruncatedSidebarLabel`, `ConnectorAvatar`, `IconStack`, `ConfirmationDialogProvider`.
- [x] **P0.3 - Engine de Temas, Tokens CSS & Fontes do Orca (`packages/ui/src/styles/`, `packages/ui/src/appearance/`)** `[L]`
  - Portar `src/renderer/src/assets/main.css` e `app-shell/appearance/document-theme.ts` mantendo identidade Harpia (`#0F1115`, `#D9531E` como tema padrao) + suporte a Light / Dark / System.
  - Adicionar todos os tokens semanticos (`--background`, `--foreground`, `--card`, `--popover`, `--app-canvas`, `--shell-frame`, `--worktree-sidebar`, `--floating-surface`, `--dialog-surface`, `--agent-working`, `--agent-question`, `--unread`, `--tab-bar`, `--tab-active`, `--pane-card-gap`, `--card-gutter`, `--app-header-height`, `--workspace-tab-row-height`, `--window-controls-width`).
  - Portar theme look presets, injecao de temas de plugins, `color-mix` contrast auto-mixing, sidebar tinting, `reduce-effects`, `window-material-runtime` (vibrancy/backdrop) e fontes bundled (`Geist` + `SymbolsNerdFontMono`).
- [x] **P0.4 - Arquitetura de Store Modular & Persistencia Real (`packages/ui/src/store/*` + `harpia-core`)** `[L]`
  - Quebrar `useHarpiaStore.ts` nos slices do Orca (`ui`, `tabs`, `workspace-layout`, `settings`, `keybindings`, `agent-status`, `workspace-attention`, `usage`, `remote`, `editor`, `terminals`, `repos`, `projects`, `project-groups`, `folder-workspaces`, `host-catalog`, `plugins`, `retained-views`, `github`).
  - Criar RPCs `settings.get`/`settings.set`/`uiState.get`/`uiState.save` no `harpia-core` (usando tabela `settings` no SQLite com debounce + `persistedUIWriteBaseline`) para persistir layout, sidebar width/open, rail, status bar, tabs/splits, workspace ativo e historico entre reinicios.
- [x] **P0.5 - Cobertura 100% i18n (`packages/ui/src/i18n/*`)** `[M]`
  - Migrar de 15 chaves estaticas para `react-i18next` com catalogos completos (`en`, `pt-BR` e demais idiomas do Orca + deteccao `System`), eliminando strings hardcoded na UI.

---

### Fase P1 - Clone Integral do App Shell, App Rail, Sidebars, Tab Groups, Modais & Multi-Window

**Objetivo:** Deixar o layout, navegacao, tabs, splits, sidebars, paletas e janelas do Harpia 100% identicos ao Orca.

- [x] **P1.1 - App Shell Chrome, Frameless Window Controls & Zoom (`AppWorkspaceShell`, `app-shell/chrome/*`)** `[L]`
  - Portar arquitetura `[data-shell-card]` com barra de titulo integrada as abas do workspace (`WebkitAppRegion: 'drag'`), `WindowControls` (macOS traffic lights offset, Windows/Linux controls, modo tiling WM Linux), `ZoomOverlay` (`Ctrl+`/`Ctrl-`/`Ctrl+0`), botoes flutuantes de toggle, retencao de views sem desmontar terminais/paginas (`useAppChromeLayout`) e `RecoverableRenderErrorBoundary` por regiao.
- [x] **P1.2 - App Rail Completo (`components/app-rail/*`)** `[L]`
  - Portar `AppRail` com calculo de capacidade e overflow `AppRailMoreMenu`, `AppRailCustomizeMenu` (escolher paginas + auto-hide), `AppRailAutoHide` + `AppRailEdgeLip` + `AppRailHideHandle`, `AppRailAccountMenu` (milestones ring + Help), `ActivityRailButton` (inbox unread), `RevealCurrentRailButton`, `WorkspaceBoardRailButton`, navegacao por setas (roving focus) e destinos para `Workspaces`, `Dashboard`, `Tasks`, `Automations`, `Artifacts`, `Skills`, `AI Memory`, `Plugins`, `Mobile`, `Diagnostics`, `Settings`.
- [x] **P1.3 - Left Sidebar Completo (`components/sidebar/*`)** `[XL]`
  - Portar `SidebarHeader`, `SidebarNav` (Search trigger, `SetupGuideSidebarEntry`, entradas de paginas, Agent Dashboard), `SidebarBotsSplit` + `SidebarBotsSection` (split redimensionavel Bots vs Projetos), modo `SidebarActivityBody` ("Agents" vs "Workspaces"), `WorktreeList` virtualizada, agrupamento (repo/host/status/none), ordenacao (`name`/`smart`/`recent`/`repo`/`manual`), filtros (`showActiveOnly`, `showSleeping`, `hideDefaultBranch`), `WorkspaceCard` completo (status badge, PR/MR checks pill, diff stats, indicador de agente ativo, emoji, mute bell, menu de contexto, rename inline, drag-to-reorder), drag-and-drop de pastas (`useSidebarProjectDrop`), `WorkspaceKanbanDrawer`, `HiddenProjectsSection`, `WslMovedProjectsSection`, `SetupScriptPromptCard`, `SidebarToolbar` e `RecentlyDeletedWorkspacesBar` com countdown.
- [x] **P1.4 - Right Sidebar Activity Workbench (`components/right-sidebar/*`)** `[XL]`
  - Portar o painel direito redimensionavel e colapsavel com activity bar movivel (`top`/`side`, reordenavel via drag-and-drop + overflow menu) hospedando: File Explorer, Source Control, Checks Panel, Ports Panel, AI Memory, AI Vault / Session List, Folder Workspaces, PR Checks, paineis de Bot (`bot-activity`, `bot-connectors`, `bot-chats`, `bot-people`) e `RetainedPluginPanels`.
- [x] **P1.5 - Unified Tab Bar & Split Tab Groups (`components/tab-bar/*`, `components/tab-group/*`, `pane-resize/*`)** `[XL]`
  - Substituir as 4 pilulas fixas (`chat`/`terminal`/`editor`/`overview`) pela arvore binaria `TabGroupSplitLayout` / `TabGroupSplitNodeTree` + `PaneSplitResizeHandle`.
  - Suportar abas unificadas (Native Chat, Terminal, Editor, Diff, Browser, Emulator, Bot Rooms), drag-and-drop de abas para reordenar ou criar splits (top/bottom/left/right), abas fixadas (pinned), `NewTabMenu` (`+` com launcher de agentes e seletor de host), `RecentTabSwitcher` (`Ctrl+Tab` MRU), `SplitPaneLanding`, `PinnedTabCloseDialog` e `RunningTerminalCloseDialog`.
- [x] **P1.6 - New Workspace Composer & Creation Progress (`components/new-workspace/*`, `worktree-creation/*`)** `[XL]`
  - Portar `NewWorkspaceComposerModal`: seletor de projeto/repo/host (`CreateFromPicker`, `RepoCombobox`), branch picker com busca remota e preview de base-ref, `SmartWorkspaceNameField` com `:emoji:` autocomplete, seletor inicial de agente/surface/modelo/permissoes, prompt inicial + attachments + notas, vinculo com issue/task (GitHub/GitLab/Linear/Jira), receita de VM efemera, `SparsePresetChooser`/`SparseDirectoryPicker`, parent worktree.
  - Portar `WorktreeCreationPanel`, `PendingNativeChatCreation` e `WorktreeSetupSteps` (retendo mensagens na fila enquanto worktree e scripts rodam).
- [x] **P1.7 - Project Admission, Cleanup & Space Manager (`sidebar/project-admission/*`, `workspace-cleanup/*`, `workspace-space/*`, `repo/*`)** `[L]`
  - Portar `AddRepoDialog` (native folder picker, clone Git URL com progresso, repos descobertos), `NonGitFolderDialog` / `AddProjectFromFolderDialog`, `ProjectAddedDialog`, `NestedRepoChecklist`, `ProjectPeek` & `ProjectAppearanceEditor` (icones/cores/imagens).
  - Portar `WorkspaceCleanupDialog` (evidencia de PR mergeado, branches obsoletas, economia de disco, exclusao em lote), `DeleteWorktreeDialog`, `PreservedBranchBatchReviewModal`, `WorktreeBaseFallbackDialog`.
  - Portar `WorkspaceSpaceManagerPanel` (tabela interativa por projeto/worktree + reclaim de `node_modules`/`target` + barra de progresso).
- [x] **P1.8 - Status Bar Completa (`components/status-bar/*`)** `[L]`
  - Adicionar `StatusBarUsageArea` (cotas/rate-limits ao vivo de Claude/Codex/OpenCode/Muse/Grok), `ResourceUsageStatusSegment` (CPU/RAM), `PortsStatusSegment`, `SshStatusSegment`, `WakaTimeStatusSegment`, `GitBlameStatusSegment`, `CaffeinateStatusSegment`, `PetStatusSegment`, `PluginStatusBarItems`, `StatusBarAttentionPill`, `WorkspaceCleanupStatusChip`, botao de Floating Terminal com attention dot e scroll lateral.
- [x] **P1.9 - Unified `Cmd+J` Palette & Separate `Cmd+P` `QuickOpen` (`components/cmd-j/*`, `worktree-jump/*`, `file-actions/quick-open`)** `[L]`
  - Portar `WorktreeJumpPalette` (`@` bot scope chip, `Tab` filter menu + `PaletteFilterChips`, `PaletteCreateWorktreeRow`, live status badges, busca cross-provider de tasks, abas de browser e terminais, `:emoji:` shortcodes, tokenized match).
  - Separar `Cmd+P` para fuzzy file finder (`QuickOpen`) backed by ripgrep + ranking por historico.
- [x] **P1.10 - Agent Dashboard Drawer, Virtualizacao & Janelas Multi-Window (`popout.html`, `space.html`)** `[L]`
  - Portar `AgentDashboardDrawer` (sheet ancorado na sidebar), virtualizacao das colunas Kanban, cards ricos (preview de mensagens/tools/thumbnail de terminal/host badge/repo icon/unread ack), `AgentTerminalDialog`, filtros e menu de configuracao.
  - Adicionar entrypoints multi-window em `apps/desktop` (`popout.html`/`popout.tsx` para `DashboardPopoutRoot` e `space.html`/`space.tsx` para `WorkspaceSpacePage`) com sincronizacao de estado via Tauri IPC.
- [x] **P1.11 - Onboarding, Setup Guide, Feature Tips, Contextual Tours & Auxiliary Notices (`onboarding`, `setup-guide`, `feature-tips`, `contextual-tours`, `crash-report`, `notifications`, `perf-notices`, `pet`, `star-nag`, `maintenance`, `managed-runtime`)** `[XL]`
  - Portar `OnboardingFlow` multi-etapas, `SetupGuideModal` + progress ring na sidebar, `FeatureTipsModal`, `ContextualTourOverlay`, `CrashReportDialog`, `NotificationCardStack`, `UpdateCard` (auto-updater UI), `ManagedRuntimeInstallRow`, banners de terminal-daemon stalled/severed, `UnexpectedSignoutCard`, `MachineNameField`, macOS TCC/update dialogs, `WorkspaceEmojiPickerPanel`, `PetOverlay`, `StarNagToastHost`.

---

### Fase P2 - Settings Suite Interativa Completa (Full-Page + Busca Global + CRUD Real)

**Objetivo:** Converter o `SettingsModal.tsx` (atualmente 15 de 17 abas read-only) na suite completa de configuracoes do Orca (`components/settings/*`, ~40+ secoes).

- [x] **P2.1 - Framework Full-Page Settings, Busca Fuzzy & Host Scope (`components/settings/*`)** `[L]`
  - Mover Settings para view dedicada (`activeView === 'settings'`) com busca fuzzy instantanea em todos os controles (`searchCandidates`), `SettingsHostScopePicker`, `ProjectSettingsHub` (configuracoes por projeto) e `BotsSettingsSection` (configuracoes por bot).
- [x] **P2.2 - CRUD Real em Todas as 17 Abas Existentes** `[XL]`
  - **Agents:** agente padrao, flags/comandos CLI customizados, workspace trust, chat/terminal choice, limpar historico.
  - **Provider Accounts:** fluxos OAuth/API-key/GCP, `AccountSwitchDialog` + preview da arvore de sessoes, reordenacao de prioridade, indicadores de cota, aviso de credenciais nao-seladas.
  - **Global Rules:** editor do `AGENTS.md` canonico, trigger de `rules.sync` e resolucao visual de conflitos/symlinks.
  - **AI Memory:** configurar providers, vincular projetos, navegador/editor wiki completo.
  - **MCP Servers:** adicionar/editar/remover/ativar servidores stdio e HTTP/SSE, health check, OAuth e deteccao de terminais obsoletos.
  - **Vault & Secrets:** CRUD de CLI profiles (`cli-vault enroll`), segredos escopados (Global/Project/Folder) + providers externos (AWS/1Password), API keys + regras de host/metodo, toggle do OS Secret Shield.
  - **Bots, Automations & Connectors:** CRUD completo, agendamento, cards de integracoes (GitHub/GitLab/Bitbucket/Gitea/Linear/Jira/Google/Composio/WakaTime) com dialogs de conexao.
  - **Browser & Computer Use:** URL padrao, mecanismo de busca, cookies/perfis, permissoes OS/TCC.
  - **Remote (SSH, Paired Servers, WSL, VMs):** formularios `SshHostAdvancedFields`, `SshPassphraseDialog`, `NodeDistMirrorDialog`, `RuntimeHostAccessForm`, `RuntimeRepairDialog`, `HostCombobox`, `AddressPicker`, receitas de VM, gerenciamento de pareamentos.
  - **Plugins:** instalar/ativar/desativar/revisar permissoes/remover/rollback/carregar dev plugin.
- [x] **P2.3 - Secoes Faltantes de Settings do Orca** `[L]`
  - Adicionar: **Appearance** (temas, looks, zoom, fontes, material de janela, card style), **Chat UI**, **Input & Editing**, **Notifications** (sons + regras), **Terminal** (shell, WebGL, fonte, scrollback, import de Ghostty/Kitty/Warp), **Quick Commands**, **Git & Source Control** (nomenclatura de branches, AI commit), **Task Sources**, **Hour Tracking / WakaTime**, **Session Search**, **Stats & Usage**, **Mobile / Mobile Emulator**, **Artifacts**, **Share Skills / Shared Links**, **Privacy & Telemetry**, **Advanced / Experimental / Dev Tools**.

---

### Fase P3 - Core Backend Vivo: FS/Watcher, Git Completo, PTY Daemon, Ports & Desktop Native (Tauri)

**Objetivo:** Ligar todas as pecas de infra ja escritas mas inativas no backend e completar as lacunas do core desktop.

- [ ] **P3.1 - Filesystem Completo, Watcher Vivo & Formatter (`harpia-core/src/{watcher,files,lib}.rs`)** `[M]`
  - Plug `NativeFileWatcher` no `HarpiaRuntime` com tracking de roots e push de eventos em lote para Tauri/WS.
  - Adicionar RPCs: `file.create`, `file.mkdir`, `file.rename`, `file.delete` (com trash/undo), `file.stat`, `file.copy`, `file.rangeRead`, `editor.format` (formatter configurado por repo com glob/timeout/cap) e utilitario USTAR/tar (`archive`).
- [ ] **P3.2 - Git Local Completo (`harpia-core/src/{git,git_scheduler,git_workflows}.rs`)** `[L]`
  - Expor `GitCatFilePool::read_object` via RPC.
  - Adicionar `git.fetch`, `git.pull`, `git.push`, `git.discard` (tracked + intent-to-add + untracked), `git.rebase` (`start`/`continue`/`abort`/autostash), `git.submodules`, `git.upstreamStatus` (ahead/behind), `git.branchCompare`, `git.commitDiff`, `git.branchRename`, `git.checkIgnored`, `git.clone` e descoberta recursiva de repos aninhados (`project-groups` + `.gitignore` glob).
- [ ] **P3.3 - PTY Daemon Persistente, Portas Cross-Platform & Proxy Localhost Vivo (`harpia-pty`)** `[L]`
  - Iniciar `daemon::start_unix_daemon` no startup e implementar transporte Windows Named Pipe + DACL SID + Win32 ConPTY suspended-child Job Object para sobrevivencia de terminais entre reinicios, mais GC de historico e notificacao de exit de processo em foreground.
  - Implementar `process_inspect.rs` (`inspect_process`, `descendant_pids`, `discover_listening_ports`) para **macOS** (`proc_pidinfo` / `SOCKINFO_TCP`) e **Windows** (`GetExtendedTcpTable` + Win32 process tree), atribuindo `workspace_id`/`terminal_id` e emitindo eventos de portas descobertas.
  - Iniciar `LocalhostWorktreeLabelProxy::bind_loopback()` no runtime (para `proxy_url` funcionar de verdade).
  - Auto-discovery completo de configs Ghostty/Kitty/Warp (`terminal.discoverConfigs`, preview diff e apply).
- [ ] **P3.4 - Perfis, Layout Ownership & Foreign SQLite Readers (`harpia-core`)** `[M]`
  - Expor `profile.transferProject`, `profile.delete`, `profile.rename` e arbitragem de `layout-owner` (desktop vs headless server).
  - Portar `foreign-sqlite-readers` (leitura segura de bancos SQLite externos do Cursor e OpenCode).
- [ ] **P3.5 - Integracao Nativa Desktop Tauri v2 (`apps/desktop/src-tauri`)** `[L]`
  - Multi-window management + persistencia/validacao de bounds + `stageBeforeUnloadSync` / graceful quit coordinator.
  - Menu bar nativo (`tauri::menu`), System Tray (`tauri::tray`) + icones template, Dock/taskbar unread badge.
  - Clipboard nativo (imagens, paths copiados, secret-clear), protocolo `harpia-media://` com range requests e validacao de cabecalho raster/PDF.
  - Notificacoes nativas (`tauri-plugin-notification`) + consulta Focus/DND + deteccao de idle/away + 9 sons de notificacao (`resources/notification-sounds/`).
  - Power-Save Blocker (`IOPMAssertion` macOS / `systemd-inhibit` Linux / `SetThreadExecutionState` Windows) para manter maquina acordada durante execucao de agentes.
  - Single-instance lock, deep-links (`harpia://`), preflight/GPU fallback, `keybindings.json` backend loader/validator, backend i18n, helper de uninstall limpo e macOS entitlements `.plist`.
- [ ] **P3.6 - Auto-Updater Real, Crash Reporting, Hang Watchdog, Observabilidade & Produtividade (`harpia-core`)** `[L]`
  - Integrar `tauri-plugin-updater` + verificacao Ed25519 + feed de releases + download/install/relaunch + `local-builds` feed + `macos-update-requirement` conectados ao `updater.rs`.
  - Implementar Crash Reporting (panic hook + minidump/Crashpad + breadcrumbs), Hang Watchdog (deteccao de stall + stack capture) e Perf Notices (scans lentos / worktrees grandes).
  - Adicionar rotating file logs + subscriber `tracing` gravando spans reais de git/agent/RPC + exportacao ZIP.
  - Footprint de memoria cross-platform (`mach_task_info` macOS / `GetProcessMemoryInfo` Windows) em `os_bridges.rs`.
  - Portar `StatsCollector` (`stats.json`), Telemetry opt-in, `star-nag`, `repository-icons` autodetection, `link-preview` (SSRF-safe OpenGraph/favicon + LRU), `notebook` (`kernel-bridge.py` + venv/conda discovery), `external-editors` completo (JetBrains/macOS bundles/remote SSH URIs/OS default open) e `wakatime-cli` runner/scheduler.

---

### Fase P4 - Native Chat Runtime Vivo, 30+ Providers, ACP JSON-RPC, Agent Hooks, Accounts, Usage & Speech

**Objetivo:** Fazer `chat.send`, ACP, os 30+ agentes, hooks, multi-account, usage, rate-limits e speech funcionarem de verdade ponta a ponta.

- [ ] **P4.1 - Supervised Provider Process & Keep-Alive Relay (`crates/harpia-core/src/provider_process.rs`)** `[XL]`
  - Gerenciador de arvore de processos estruturados (fora de PTY interativo) com orphan guards, process-group reaping, stderr tailing e relay com ack-cursor para reconexao/replay sem perda de eventos.
- [ ] **P4.2 - Cliente ACP JSON-RPC 2.0 & Shared Server Pool (`crates/harpia-core/src/acp/`)** `[XL]`
  - Transporte stdio JSON-RPC 2.0 bidirecional, `initialize`/negociacao de capacidades, `session/new|resume|close`, `session/prompt`, `session/cancel`, roteamento de permissoes/elicitacoes e pool compartilhado com leases/retirement.
  - Implementar todos os **22 dialetos ACP** (mapeamento de notificacoes, effort/thinking/fast-mode, model variant collapsing, `modelCommand` fallback, stop probes de subagents, classificacao de erros/auth/rate-limits).
- [ ] **P4.3 - Drivers Nativos Estruturados & Catalogo Completo de 30+ Providers** `[XL]`
  - **Claude Code:** processo vivo `--output-format stream-json --input-format stream-json`, controle de permissoes, subagents, background tasks, slash commands, model catalog e leitura/import de transcripts.
  - **Codex:** `codex app-server` JSON-RPC completo, copia de conversas/rollouts, tip-forking, home lock e trust config.
  - **Pi:** runtime JSONL-RPC vivo, extensoes gerenciadas e import de transcripts.
  - **+18 Providers faltantes no catalogo:** adicionar `opencode2`, `omp`, `hermes`, `kiro`, `devin`, `cline`, `auggie`, `codebuddy`, `command-code`, `deepseek`, `dsh`, `jcode`, `kilo`, `mimo`, `minimax`, `muse`, `openclaude`, `qoder`, `qoder-cn`, `zcode`, com probing de modelos, auth stores e sanitizers de ambiente.
- [ ] **P4.4 - Loop Vivo de `chat.send`, Streaming, Compaction & Transcript Adoption (`agents_store.rs`)** `[L]`
  - Ligar `chat.send` e drenagem de `chat_queue_items` aos drivers vivos, emitindo deltas estruturados (texto, reasoning, tool calls, diffs, tarefas, aprovacoes) via push events e atualizando `ChatSessionStatus` automaticamente.
  - Implementar `chat.fork` com copia real de conversa do provider, compactacao real (`/compact` ou resumo headless), `AgentSessionRecoveryCapsule` persistente e watcher/adoption de transcripts externos de CLI.
- [ ] **P4.5 - Managed Agent CLI & Auto-Updater (`managed-agent-cli`, `agent-cli-update`)** `[L]`
  - Download, verificacao SHA-256 (`verify_binary_sha256`), extracao, instalacao e auto-update de copias gerenciadas dos CLIs de agentes (`claude`, `codex`, `opencode`, `cursor`, `copilot`, `grok`, `kimi`, `omp`) com floor de versao e injecao no `PATH`.
- [ ] **P4.6 - Loopback Agent Hook Server, Instaladores & OSC 7501 (`agent-hooks`)** `[XL]`
  - Servidor HTTP loopback para ingress de hooks de agentes com instaladores/patching seguros (JSON/TOML/YAML/plugins) para 20+ agentes, decisao sincrona `PreToolUse` (allow/deny/rewrite) e relay WSL.
  - Parser e responder `OSC 7501` (`terminal.program-status.v1`) no `harpia-pty` mesclado com eventos de hook.
- [ ] **P4.7 - Multi-Account OAuth/Keychain Capture & Auto-Switch (`*-accounts`)** `[XL]`
  - Fluxos de login OAuth/browser/CLI, captura/restauracao de credenciais em keychain + arquivo para Claude, Codex, Antigravity, Cursor, Grok, OpenCode e troca automatica disparada por `usage-limit` real.
- [ ] **P4.8 - Background Usage Scanner & Live Rate-Limits Poller (`usage`, `rate-limits`)** `[L]`
  - Worker em background executando `scan_transcript_usage_incremental` + parsers SQLite/JSONL (Claude, Codex, OpenCode, Muse), tabela de precos por modelo, cache comprimido, atribuicao por worktree/automacao e RPCs `usage.summary`/`usage.timeseries`.
  - Servico de polling de rate-limits/cotas para os **13 providers** (OAuth/cookies/API keys) com retry-after backoff e integracao direta com `account.switchAfterLimit`.
- [ ] **P4.9 - Speech (Local Whisper/VAD + Cloud STT) & Headless Text Generation (`speech`, `text-generation`)** `[L]`
  - Pipeline real de captura de audio, worker local `whisper.cpp`/`transcribe.cpp` + Silero VAD + gerenciador de modelos GGUF, cliente OpenAI cloud STT e dicionario customizado persistente.
  - Servico `text-generation` headless (sem tools, cancelavel, com timeout/fallback) para mensagens de commit IA (`git.commit.recipe`), descricoes de PR, auto-naming de chats e limpeza de ditado.

---

### Fase P5 - Clone Completo das UIs de Native Chat, Terminal, Monaco Editor, Diff & Source Control

**Objetivo:** Substituir os workbenches MVP atuais pelos componentes completos do Orca.

- [ ] **P5.1 - `CommentMarkdown` Renderer Completo (`components/comment-markdown/*`)** `[L]`
  - GFM, syntax highlighting com botao copy, KaTeX math, diagramas Mermaid, GitHub callouts, lightbox de imagens com zoom/fallback, streaming com word-fade, RTL/LTR, `@mentions` e links clicaveis de arquivos do workspace.
- [ ] **P5.2 - Native Chat Timeline, Tools, Approvals, Subagents & Composer Rico (`components/native-chat/*`, `agent*`, `native-chat-recovery`)** `[XL]`
  - Timeline estruturada: `NativeChatToolRun`, `NativeChatToolLine`, `NativeChatDiffCard`, `NativeChatTurnDiffRollup`, `NativeChatTaskList`, reasoning disclosure, `NativeChatSubagentSheet` / `NativeChatStructuredDock`, inline visuals.
  - Cards interativos: `NativeChatApprovalCard` (command/path/plan/URL + decline-with-note), `NativeChatQuestionCard`, `NativeChatContextUsageRing`, `NativeChatUsageLimitDock` + countdown auto-continue, `NativeChatInterruptedContinue`, per-turn rewind dialog, MCP tray.
  - Composer rico: inline pills (`@file`, `@chat`, `@bot`, `/skill`), autocomplete menus, drag-drop/paste de imagens e arquivos, reply/selection-quote chips, historico de prompt (`Up`/`Down`), fila editavel/reordenavel com "Send Now" e drafts persistentes.
  - Auxiliares: `AgentLaunchPicker` omnibox, `AgentCliUpdateCard`, `AgentCommandFailedDialog`, `AgentSessionContinuationDialog`, workspace trust prompt, crash/restart recovery toast + resume tree e `SessionSearch` UI (ligado a `chat.search`).
- [ ] **P5.3 - Terminal Workbench Completo (`terminal`, `terminal-pane`, `floating-terminal`, `standalone-terminal`, `plain-ssh-terminal`, `terminal-quick-commands`, `ports`)** `[L]`
  - Barra `TerminalSearch` (`Ctrl+F` ligado ao `@xterm/addon-search`), `TerminalContextMenu`, tab strip com drag-reorder/bulk-close/reopen-closed, banners `SessionRestoredBanner` e process-exit, seletor de shell, indicadores de status/conclusao de agente, drag handles de resize.
  - `TerminalQuickCommandDialog` (CRUD de comandos rapidos por escopo global/projeto/agente).
  - Floating terminal redimensionavel/arrastavel independente de aba, standalone pop-out terminal e `PlainSshTerminalView`.
  - `PortsPanel` dedicado (portas locais + SSH, detalhes de PID, abrir no Browser/copiar URL, proxy `.harpia.localhost`, dialog de SSH port-forward).
- [ ] **P5.4 - Monaco Editor, File Explorer Recursivo, Specialized Viewers & Combined Diff (`editor`, `diff-comments`, `notes`, `script-editor`, `artifacts`)** `[XL]`
  - Integrar `@monaco-editor/react` multi-tab (syntax highlighting, minimap, find/replace, view-state persistence, inline git blame por linha, gutter context menu, autosave recovery, `ExternalFileChangeBanner` + compare).
  - `FileExplorer` recursivo virtualizado (criar/renomear/deletar com undo, drag-and-drop).
  - Viewers especializados: Markdown preview completo (TOC/frontmatter/Mermaid/PDF export), `PdfViewer` (`pdf.js`), `MermaidViewer` + `DiagramViewerModal`, Jupyter Notebook com execucao de celulas, Media/Video/Audio/SVG viewer, `ScriptEditor` auto-sizing.
  - `CombinedDiffViewer` virtualizado multi-arquivo + threads persistentes de `diff-comments` com drag de range de linhas + `SendNotesButton`/`NotesSendMenu` para enviar notas direto ao agente.
  - `ArtifactsPage` completa (busca, filtro, paginacao, exclusao em lote, drawer de detalhes, compartilhamento).
- [ ] **P5.5 - Source Control Completo, Dictation UI, Link Actions & Clipboard (`source-control`, `dictation`, `link-actions`, `clipboard`)** `[L]`
  - Source Control completo: `BaseRefPicker`, `DetachedHeadBadge`, branch switcher/create/delete, amend/push/pull/fetch/sync/stash/discard-hunk/discard-file, gerador de commit IA, rebase/conflict operation row, multi-repo `TaskFolder` unificado, grafo SVG de commits com lanes e `ChecksPanel`.
  - `Dictation` UI completa (botao mic no composer, AudioWorklet capture + resampler, hold-to-dictate, `DictationIndicator` volume meter, download de modelo, retry/failure pills).
  - `LinkActionPopover` + `LinkRoutingPreferenceDialog`, `SelectedTextCopyMenu` e `CopyTextButton`.

---

### Fase P6 - Security, Vault Vivo, OS Keychains, Loopback API Gateway, OS Sandbox & AI-Vault-Search

**Objetivo:** Tornar toda a camada de seguranca do Harpia 100% operacional em runtime, igual ao Orca.

- [ ] **P6.1 - Keychains Nativos do OS (`crates/harpia-vault/src/sealing.rs`)** `[M]`
  - Implementar leitura/escrita real da chave mestra em **macOS Keychain** (`security`/Security.framework), **Windows DPAPI** (`CryptProtectData`/`CryptUnprotectData`) e **Linux Secret Service** (D-Bus `org.freedesktop.Secret`), com probes de degradacao (`basic_text`/mock keychain).
- [ ] **P6.2 - External Secret Providers & Injecao em Processos (`secrets.rs`, `harpia-core`)** `[M]`
  - Executar `aws secretsmanager get-secret-value` (com extracao de chave JSON + dedup em lote) e `op inject`/`op read` em `resolve_values_internal`.
  - Ligar `resolve_values_internal` em `agent.launch` e `terminal.create` + adicionar comando `harpia secrets run -- <cmd>`.
- [ ] **P6.3 - CLI Vault RAM Bundles, Auto-Enroll & Modal de Aprovacao (`cli_vault.rs`)** `[M]`
  - Plug `EphemeralRamBundle` (`/dev/shm` + CAS reseal + shred) no `CliVaultStore` para suportar perfis com arquivos (`aws`, `gcloud`, `kubectl`, `docker`, `gh`) + varredura de orfaos em background.
  - Implementar `cli-vault enroll` (auto-discovery) e fluxo RPC + modal UI para `issue_approval_grant`.
- [ ] **P6.4 - Servidor HTTP Loopback Real para API Keys Gateway (`api_keys.rs`)** `[L]`
  - Subir listener Axum/Hyper real em `127.0.0.1:0` validando `Host`/`Origin`, consumindo slots do `ApiKeyGatewayLeaseManager`, aplicando `allowed_hosts`/`allowed_methods`/cota diaria, injetando headers/query selados, encaminhando HTTPS via `reqwest` (com guarda SSRF/redirect), scrubbing de resposta e gravacao no `SealedAuditLog`.
  - Adicionar `harpia keys run --key <name> -- <cmd>` e `harpia http --key <name> <url>`.
- [ ] **P6.5 - Execucao Real em Sandbox OS (`bwrap` / `sandbox-exec`) & Hook Installer (`shield.rs`)** `[L]`
  - Envolver processos de agentes/terminais em `bwrap` (Linux) e `sandbox-exec` (macOS) usando os perfis ja gerados; adicionar `harpia sandbox run -- <cmd>`, `PreToolUse` hook installer para protecao de arquivos e modo `soft-scrub` + auditoria unificada.
- [ ] **P6.6 - AI Vault Session Scanner & FTS5/BM25 Search (`ai-vault`, `ai-vault-search`)** `[XL]`
  - Descobrir e parsear sessoes externas nos homes dos agentes (Claude, Codex, Cursor, Gemini, OpenCode, Devin, Antigravity, etc.) com cache incremental, indexacao SQLite FTS5/BM25, paginacao por cursor e resume/handoff.

---

### Fase P7 - Extensoes Vivas: Global Rules Reais, Skills Bundled, Plugin Worker Runtime, MCP Host & AI Memory

**Objetivo:** Sair de diretorios sandbox isolados para runtime completo de regras, skills, plugins, MCP e memoria.

- [ ] **P7.1 - Global Rules nos Homes Reais + 3-Way Merge (`extensions.rs`)** `[S]`
  - Sincronizar `rules.sync` nos caminhos reais do usuario (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, etc.) e arquivos locais do projeto, com RPCs de inspecao, diff e 3-way merge.
- [ ] **P7.2 - Bundled Skills, Guides, Stubs & Multi-Root Discovery (`skills/`, `skill-guides/`, `skill-stubs/`, `resources/skills/`)** `[M]`
  - Portar e rebrandear para Harpia todas as 12 skills (`harpia-cli`, `harpia-cli-vault`, `harpia-computer-use`, `harpia-emulator`, `harpia-emulator-android`, `harpia-jira`, `harpia-linear`, `harpia-per-workspace-env`, `harpia-plugin-authoring`, `jira-tickets`, `linear-tickets`, `orchestration`), guias, stubs, `current-manifest.json`, `released-digests.json` e `resources/native-chat-visuals/`.
  - Suportar descoberta multi-root (User, Workspace, Plugin, Bundled, WSL), instalacao por zip/tar, remocao e sync para homes de agentes + **Skills RailPage UI**.
- [ ] **P7.3 - Plugin Worker Runtime, SDK Declarativo, Iframe Host & Bundled Plugins (`resources/plugins/`, `extensions.rs`, `components/plugins/*`)** `[XL]`
  - Subir processos worker sandboxed para plugins (Node/Deno/WASM), impor `require_plugin_capability`, entregar eventos (`agent.tool.before`/`.after`, workspace hooks), comandos, status-bar items e content packs.
  - Portar SDK `resources/plugins/` (`declarative/` runtime + `.d.ts`, `types/`, `bundled-plugins.json`, temas VS Code/GitHub e receitas Multipass).
  - Portar `plugin-frame-guest` (iframe/webview sandbox com budget de envio), `PluginDeclarativeView` renderer e **Plugins RailPage + Marketplace + Trust/Update/Rollback Dialogs**.
- [ ] **P7.4 - MCP Host/Client Bridge, Shared Processes & Real Agent Config Merge (`mcp-servers`)** `[L]`
  - Implementar `harpia mcp connect` / `stdio-bridge`, supervisor de servidores MCP compartilhados, resolucao `${HARPIA_VAULT:...}` em runtime, health checks, OAuth MCP e merge cirurgico JSON/TOML nos arquivos reais de config dos agentes (`~/.claude.json`, `~/.codex/config.toml`, etc.).
- [ ] **P7.5 - AI Memory Engine & Wiki RailPage UI (`ai-memory`, `components/ai-memory/*`)** `[L]`
  - Adicionar busca FTS5/semantica, adaptador de provider externo (ex. Akita CLI/HTTP/auth/auto-link), import/export, captura automatica de observacoes via hooks e portar **AI Memory RailPage** (project rail, markdown viewer/editor, criacao/exclusao, manutencao `lint`/`forget-sweep`/`curator`/`auto-improve`/`compact`/`bootstrap`).

---

### Fase P8 - Integracoes Vivas, Webhooks, Automações Vivas, Bots Vivos, Orquestração Viva & UIs Completas

**Objetivo:** Conectar todos os servicos externos via HTTP/GraphQL/OAuth e dar execucao real a Automations, Bots e Orchestration com suas UIs completas do Orca.

- [ ] **P8.1 - Git Forges Vivos (`github`, `gitlab`, `bitbucket`, `azure-devops`, `gitea`) & PR Watch** `[XL]`
  - Clientes REST + GraphQL + `gh`/`glab` auth stores; CRUD de PRs/MRs, diffs, comentarios inline, reviewers, merge, pipelines/jobs, GitHub Projects v2 e polling `pr-watch` de CI checks com auto-acoes.
- [ ] **P8.2 - Trackers & Produtividade Vivos (`linear`, `jira`, `google`, `composio`)** `[XL]`
  - Linear GraphQL SDK + OAuth/token refresh + rate budgeting; Jira REST v3 client (ligado ao codec ADF existente); Google OAuth PKCE + Gmail/Calendar/Drive/Docs/Sheets/Contacts; Composio REST + auth configs + bot tools.
- [ ] **P8.3 - Webhooks Engine (`webhooks`)** `[L]`
  - Ingress HTTP de webhooks (local e via cloud relay), verificacao HMAC/assinatura, host ledger, persistencia/inspecao de chamadas, recovery sweep e roteamento para `AutomationStore::trigger_event`.
- [ ] **P8.4 - Workspace Hooks Parity (`workspace-hooks`)** `[S]`
  - Fingerprinting de confianca por repo + prompt UI (`created-worktree-setup-trust`), injecao de `HARPIA_CLI` e execucao via WSL.
- [ ] **P8.5 - Automations Scheduler & Dispatcher Vivo + UI Completa (`automations`, `components/automations/*`)** `[XL]`
  - Loop Tokio de 60s em `HarpiaRuntime`/`harpia serve` chamando `evaluate_due_runs`, catch-up de reinicio dentro da janela de graca, dispatch real em PTY/Chat/Bot, captura de output snapshot e `complete_run` automatico.
  - Portar **Automations RailPage**, `AutomationEditorDialog` (cron/interval/event/templates/prechecks), `AutomationRunsDashboard` e `AutomationRunDetailsPage`.
- [ ] **P8.6 - Bots Runtime Vivo, Connector Cloud, Avatars & UI Completa (`bots`, `connector-cloud`, `avatar-generation`, `components/bots/*`)** `[XL]`
  - Runner agendado/manual "Look Around", runner noturno de tidy-up do `MEMORY.md` via agente, transicoes vivas de `bot_items`, mention fan-out de `bot_groups` e geracao de avatar via agente (`codex`/`grok`/`antigravity`) + cache.
  - Cliente Connector Cloud (poll/wake socket, outbox/acks, team shares, Slack Block Kit cards + thread mirroring, conectores GitHub/Linear/Google).
  - Portar **UI completa de Bots**: `SidebarBotsSection`, `BotHomeChat`, `BotGroupChat`, `BotItemsList`/`BotItemPane`, `NewBotDialog`/`ImportBotDialog`/`BotTemplatesDialog`, `BotPicturePicker`, `BotShareDialog`, `HandToBotFlow`, `BotSettingsView`, `BotMemoryTopicFiles` e `BotConnectorsPanel`.
- [ ] **P8.7 - Orchestration Coordinator Loop Vivo, Federation & UI Completa (`orchestration`, `components/orchestration/*`)** `[XL]`
  - Loop `Coordinator` Tokio em `HarpiaRuntime`: selecionar/spawnar workers (PTY ou Native Chat) nos worktrees alvo, injetar briefs, monitorar heartbeats/stalls/exits, conduzir convergencia do DAG (`decomposing` -> `dispatching` -> `monitoring` -> `merging` -> `done`), `ask`/`reply` com timeout, escalacao para `DecisionGate`, RPC/UI para `issue_mail_approval_grant` e federacao cross-machine sobre paired servers.
  - Portar UI de `orchestration/setup`, visualizacao do Task DAG, monitor de `WorkerDispatch` com stop/open e inspetor de `MailboxMessage`.
- [ ] **P8.8 - UIs Completas de TaskPage, PullRequestPage & GitHub/GitLab Dialogs (`task-page`, `pull-request-page`, `github*`, `gitlab*`, `integrations`)** `[XL]`
  - Portar `TaskPage` unificada (GitHub/GitLab/Linear/Jira em Board/Table/List + criar issue + abrir worktree da task).
  - Portar `PullRequestPage` in-app (conversa, diff com comentarios inline + `PRViewedCheckbox`, aba Checks com rerun/"fix with AI", reviewers, merge).
  - Portar `github-project` (Projects v2 Board/Table/Roadmap), `github-item-dialog`, `gitlab-item-dialog` e cards/dialogs de `integrations`.

---

### Fase P9 - Remote, SSH Vivo, WSL Vivo, `harpia serve` Hardened, `orcad` Remoto & Ephemeral VMs

**Objetivo:** Transformar toda a camada remota de metadados SQLite em operacao distribuida real e segura.

- [ ] **P9.1 - `harpia-server` Hardened, E2EE Real, Pairing & Servico OS (`crates/harpia-server`, `remote.rs`)** `[L]`
  - Permitir bind nao-loopback com politica explicita (`--bind`, `--allow-public`/`--refuse-public`), ligar `evaluate_network_source` e `is_rpc_allowed_for_role` como middleware real no Axum.
  - Implementar handshake E2EE real (X25519 + XSalsa20/ChaCha20-Poly1305 + anti-downgrade v2 latch) e autenticacao por token/pareamento QR (`--mobile-pairing`, `--grant-desktop-control`).
  - Adicionar `--supervise` (backoff exponencial + circuit breaker 6 falhas/15m), `--reclaim-stale-lock`, `serve reset-identity`, `serve restore resume` e `serve service install|status|uninstall` (`launchd` / `systemd --user`).
- [ ] **P9.2 - Live SSH Transport, Tunnels & SFTP (`src/main/ssh/*` -> `crates/harpia-core/src/ssh/`)** `[XL]`
  - Cliente SSH real (`russh` / `ssh` ControlMaster) com auth por agent/chaves/FIDO2/keyboard-interactive, parser de `~/.ssh/config` e `~/.ssh/known_hosts`, local & SOCKS5 port-forwarding vivo (`SshPortForwardManager`), SFTP/tar transfer, execucao remota de workspaces/git/terminais e URIs de editor remoto (`vscode-remote://`, `zed://ssh/`).
- [ ] **P9.3 - Headless Remote Daemon (`orcad` / `managed-server`)** `[XL]`
  - Deploy remoto do binario `harpia` via SSH/WSL com verificacao SHA-256, slots de ativacao atomica e rollback transacional, pre-launch profile snapshot, censo de terminais ativos antes de update, cancel-stop, decommission e `orcad` stdio bridge.
- [ ] **P9.4 - Live WSL Host & `wsl-guest` Relays (`src/main/wsl/*`, `src/wsl-guest/*`, `components/wsl-*`)** `[L]`
  - Descoberta `wsl.exe -l -v` + pool de execucao, conversao Windows<->WSL drive/UNC, relays `wsl-guest` (agent hooks, browser network, plugin overlay), `wsl-cli-installer` e **UIs WSL** (`WslHostMark`, `WslHostStoppedNotice`, `WslDriveProjectGitRow`, `WslMoveDialog`).
- [ ] **P9.5 - Live Ephemeral VMs (`ephemeral-vm`, `environment-providers`)** `[L]`
  - Parser de `environmentRecipes` no `harpia.yaml`, `shell-recipe-driver` (provision/connect/suspend/cleanup), espera por `--recipe-json`, wake-on-activate, limpeza de VMs orfas e `vm recipe doctor` / `vm env doctor`.
- [ ] **P9.6 - `apps/web` Remote Pairing, Device Keys, Web E2EE & Capability Gating (`apps/web/`)** `[L]`
  - Portar `WebConnect.tsx` (pairing code/URL, environments salvos, security notice), `web-device-key-store`, `web-e2ee` v1/v2, cliente WSS relay, `web-preload-api` capability gating (desabilitando recursos desktop-only no browser) e otimizacoes do `vite.web.config.ts` (`base: './'`, KaTeX/PDF.js assets).

---

### Fase P10 - Browser/CDP Vivo, Mobile Emulator Vivo, Computer Use Nativo & Panes de UI

**Objetivo:** Sair dos stubs em `harpia-cdp` para automacao visual e de dispositivos 100% viva no backend e na UI.

- [ ] **P10.1 - Live Chromium/WebView, `CdpWsProxy`, `agent-browser` (~45 ops) & Password Vault (`crates/harpia-cdp/src/browser*`)** `[XL]`
  - Spawn/attach de Chromium isolado (`--user-data-dir`, `--disable-non-proxied-udp`) + servidor `CdpWsProxy` real (HTTP/WS com validacao DNS-rebinding + Bearer constant-time).
  - Motor completo CDP: AX/DOM snapshot com `@ref` e `--delta`, locators, mouse/keyboard/scroll/drag/upload/download/dialog/eval/wait/screenshots/PDF, network/console capture e `Fetch` interception, cookies/storage, device/geo/offline emulation, `Page.startScreencast`, extensoes Chrome + WebAuthn passkeys, `doc-preview://` e `browser-passwords` (autofill sem expor segredo ao agente + post-fill taint guard).
  - Preloads de webview (`browser-guest`, `browser-extension-*` MV3, `doc-preview-link-interception`, `native-chat-visual-guest-theme`).
- [ ] **P10.2 - In-App Browser Pane UI (`components/browser-pane/*`)** `[XL]`
  - Tab/pane de browser completo: address bar + sugestoes, back/forward/reload, viewport presets, find-in-page, downloads, DevTools dock, element-grab & markup annotation overlay, password fill/save prompts, history dialog, extension side-panel e remote screencast view.
- [ ] **P10.3 - Live Mobile Emulator (Android `adb`/`scrcpy` + iOS `simctl`/`serve-sim`) & Emulator Pane UI (`crates/harpia-cdp/src/emulator*`, `components/emulator-pane/*`)** `[XL]`
  - **Android:** SDK/AVD discovery, `avdmanager`/`emulator` boot, `adb`, APK install/launch, permissoes, `uiautomator` AX tree, `logcat`, `scrcpy-server` deploy + streaming H.264/AVCC + controle UHID.
  - **iOS:** `xcrun simctl` inventory/boot/shutdown/rotate, `serve-sim` MJPEG streaming, AX tree, hardware keyboard layout e gestos multi-touch.
  - **UI:** `EmulatorPane` completo (seletor de device, frame de hardware + botoes home/back/rotate, surface de video ao vivo, proxy de toque/gesto/teclado e guia de setup).
- [ ] **P10.4 - Live Computer Use Nativo (macOS / Linux / Windows) (`crates/harpia-cdp/src/computer_use*`, `native/computer-use-*`)** `[XL]`
  - Drivers nativos/sidecars: **macOS** (Swift `AXUIElement` + `ScreenCaptureKit` + `CGEvent`), **Linux** (`AT-SPI-2.0` + Wayland/X11), **Windows** (`UIAutomation` + DXGI + `SendInput`).
  - Operacoes completas: `launch-app` em background, `list-apps`/`list-windows`/`get-app-state` + screenshot/AX diff, `click`/`dblclick`/`secondary-action`/`drag`/`scroll`/`type-text`/`press-key`/`hotkey`/`paste-text`/`set-value`/`wait` + watcher de permissoes macOS TCC.

---

### Fase P11 - Modulos Nativos OS Restantes & Paridade Total da CLI (`harpia`)

**Objetivo:** Completar os helpers nativos de sistema operacional e os ~130 subcomandos faltantes da CLI.

- [ ] **P11.1 - Helpers Nativos de OS (`native/*` -> Rust/Swift/Win32 crates)** `[L]`
  - `wayland-clipboard` (16 MiB cap `zwlr_data_control_manager_v1` / X11).
  - `menu-bar-macos` (`NSStatusItem`), `notification-status-macos`, `keyboard-layout-macos` (Carbon), `socket-owner-macos`, `process-footprint-macos`.
  - `windows-security` (SID SDDL/Named Pipe/JobObject), `windows-registry`, `windows-notifications` (Focus Assist), `windows-agent-hook`, `windows-cli-launcher` (shim + UAC elevation).
  - `provider-exec` (launcher limpo com isolamento de FD/env/process-group), `resources/onboarding/feature-wall/` (capturas reais do Harpia), icones de agentes/terminais e scripts de empacotamento Linux (`after-install.sh`/`after-remove.sh`).
- [ ] **P11.2 - Paridade Total da CLI (`crates/harpia-cli` vs `src/cli/specs/*`)** `[XL]`
  - Flags globais em todos os comandos: `--environment`, `--pairing-code`, `--host`, `--worktree` (`branch:`/`path:`/`name:`/`id:`/`current`/`active`), `--on`.
  - Top-level & utilitarios: `harpia open`, `harpia <url>`/`open-url`, `claude-teams`, `agent-teams-tmux`, `mcp stdio-bridge`, `auth login|status|logout`, `http --key`, `keys run`, `secrets run`, `sandbox run`, `search` (agent conversation FTS com `--scope`/`--fresh`/`--cursor`/`--index-status`), `speech openai-key`, `ports`, `diagnostics memory`, `workspace cleanup preview|run|report`, `reference`, `profile state exports|rollback`, `webhooks`.
  - Server/Daemon/Environment/Remote: todas as flags de `serve`, `serve restore resume`, `serve reset-identity`, `serve service install|status|uninstall`, `terminal-daemon status|restart`, `terminal show|switch|rename|split|close|set-pane-title`, `terminal read --screen|--cursor`, `environment add|list|show|rm|status|update|rollback|recover|stop|forget|cancel-stop`, `host name|rm`, `pair` QR + `pair devices`, `vm recipe doctor`, `vm env doctor`.
  - Visual/Device automation: ~45 subcomandos `browser *`, 14 subcomandos `computer *` e 14 subcomandos `emulator *`.

---

### Fase P12 - Infraestrutura Cloud (`cloud/`) & Aplicativo Mobile Companion (`mobile/` Expo/RN)

**Objetivo:** Completar o ecossistema fora da LAN (Cloud Relay, Push Gateway, Connector Wake e App Mobile iOS/Android).

- [ ] **P12.1 - Harpia Cloud Workspace (`cloud/`)** `[XL]`
  - `cloud/apps/relay`: servidor Director & Cell (leases, regional rehoming, evacuacion/fencing, Postgres/SQLite).
  - `cloud/apps/relay-edge`: Cloudflare Workers + Durable Objects (`HostRelay`, `SpliceRelay`, `UserHosts`, Hyperdrive, JWT, preauth rate limiter).
  - `cloud/apps/relay-ingress`: TLS proxy (`SIGHUP` cert reload, graceful drain, edge routing).
  - `cloud/apps/relay-fence-broker`: broker privado de fencing/leases.
  - `cloud/apps/push`: Mobile Push Gateway (APNs HTTP/2 + FCM service account, auth X25519 challenge, cotas e remocao de tokens mortos).
  - `cloud/apps/connector-wake`: Worker + Durable Object `ConnectorHost` para acordar desktops conectados via WebSocket em webhooks Slack/Linear/GitHub.
  - `cloud/packages/*`: `relay-contract`, `push-contract`, `connector-contract`, `cloud-database`, `postgres-schema`.
- [ ] **P12.2 - Aplicativo Mobile Companion (`mobile/` Expo / React Native) + Mobile Pairing UI no Desktop** `[XL]`
  - Projeto Expo/RN (`dev.harpia.app`) com Expo Router, TanStack Query persistence e i18n.
  - Telas completas: pareamento QR (`pair`, `pair-scan`, `pair-confirm`), onboarding, troubleshooting, notificacoes, settings completas e telas por host (`dashboard`, `session`, `files` + preview, `source-control`, `review`, `pr`, `tasks`, `automations`, `accounts`, `mcp`, `bots`, `browser`, `history`, `groups`).
  - Transporte E2EE v1/v2 + anti-downgrade latch + supervisor Relay/Direct LAN com upgrade automatico.
  - `TerminalWebView` (`@xterm/xterm` + WebGL + keybar + quick commands), modulo nativo `@harpia/expo-two-way-audio` para ditado movel, `expo-notifications` + APNs/FCM + modulos nativos Expo (`gzip-utf8-codec`, `mobile-web-shell`, `notification-dismissal`, `play-store-presence`, `reserved-regions`, `window-controls-inset`).
  - Desktop **Mobile Pairing RailPage** (`components/mobile/*`): gerador de QR + countdown, seletor LAN/Relay + interfaces de rede, status/reparo de Firewall Windows, gestao/revogacao de devices pareados e toast de pareamento.

---

## 4. Referencia Rapida de Contagem

- **Fases totais:** 13 (`P0` a `P12`)
- **Blocos de entrega detalhados:** 64 itens principais (todos `[ ]` pendentes)
- **Ordem recomendada de ataque para impacto imediato:**
  1. **P0 + P1 + P2 + P5** -> Clona 100% da UI, UX, temas, tabs/splits, sidebars, Settings, Chat UI, Monaco Editor, Diff e Terminal do Orca no Harpia Studio.
  2. **P3 + P4 + P6 + P7** -> Liga todos os runtimes locais vivos (Watcher, PTY daemon, Native Chat + 30+ providers + ACP + Hooks, Vault/Keychains/Gateway/Sandbox, Skills/Plugins/MCP/AI Memory).
  3. **P8 + P9 + P10 + P11** -> Liga integracoes externas, Automations/Bots/Orchestration vivos, Remote/SSH/WSL/`orcad`/VMs, Browser/Emulator/Computer Use vivos, modulos nativos OS e 100% da CLI.
  4. **P12** -> Cloud Relay/Push/Wake e App Mobile Companion (Expo/RN).
