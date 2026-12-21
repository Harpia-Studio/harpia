# PSTER Backlog — Features Autorais para o Harpia

> **Branch alvo:** `pster-main` (`harpia`)  
> **Princípio:** cada item abaixo descreve o **objetivo e o encaixe nativo no Harpia** — aproveitando contratos, serviços Effect, MCP autenticado por thread, CLI `harpia`, `SecretResolver`, `SecretRequests`, `ManagedPolicy`, Harpia Connect e múltiplas superfícies (Web, Desktop, Mobile) — em vez de portar detalhes internos de implementação do Orca ou do Harpia.

---

## Diretrizes Arquiteturais (Harpia)

Ao transformar itens deste backlog em planos e PRs (via branch isolada a partir de `upstream/main`, merge `--no-ff` em `pster-main`), seguir [AGENTS.md](AGENTS.md) e [FORK_WORKFLOW.md](FORK_WORKFLOW.md):

- **Contratos primeiro:** mudanças de wire/RPC entram em `packages/contracts` para manter `apps/server`, `packages/client-runtime`, `apps/web`, `apps/desktop`, `apps/mobile` e `apps/mobile-nitro` alinhados.
- **Serviços Effect no servidor:** regras de negócio vivem em serviços Effect (`Effect.fn("Service.operation")`) com handlers de transporte finos; capacidades acionáveis por humanos ficam acessíveis via CLI/MCP/scheduled tasks quando fizer sentido.
- **Remote-ready & permissões:** mutações de cliente usam `createEnvironmentRpcCommand` e `CLIENT_GUARDED_RPC_SCOPES`; tudo deve funcionar localmente, via Tailscale/remoto e via Harpia Connect (incluindo servidores headless sem interface gráfica).
- **Superfícies & i18n:** verificar impacto em Web, Desktop, Mobile (`apps/mobile` e `apps/mobile-nitro`), command palette/keybindings e traduções (`apps/{web,mobile}/src/i18n/translations`).
- **Configurações (UI):** toda feature autoral nova que tiver painel de configuração deve ganhar **sua própria página dedicada** dentro do grupo **Harpia Features** na barra lateral do modal de Settings (acima de `Agents`) — sem misturar features diferentes na mesma página nem alterar as telas nativas do upstream.

---

## Visão Geral

| ID         | Status / Prioridade | Feature                                                                          | Encaixe nativo no Harpia                                                                                                                                                                                                                                                                                                                                                                                                                       |
| :--------- | :-----------------: | :------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PSTER-01` |    **Concluído**    | **Multi-Root Workspaces**                                                        | Entregue no PR #2 (`feat/multi-root-workspaces`).                                                                                                                                                                                                                                                                                                                                                                                              |
| `PSTER-02` |    **Concluído**    | **Secrets & Vault** (Env Vars, API Keys, CLI Vault, Secret Shield, Managed Sudo) | Entregue no PR #3 (`feat/secrets-vault`).                                                                                                                                                                                                                                                                                                                                                                                                      |
| `PSTER-03` |    **Concluído**    | **Project Policy & Guardrails** (Policy Gate, Peer Guard & Governança Crítica)   | Entregue no PR #4 (`feat/project-policy-guardrails`).                                                                                                                                                                                                                                                                                                                                                                                          |
| `PSTER-04` |    **Concluído**    | **Global Rules (`~/.agents/AGENTS.md` Sync)**                                    | Entregue no PR #5 (`feat/global-rules-sync`).                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PSTER-05` |    **Concluído**    | **AI Memory (Akita)**                                                            | Entregue no PR #6 (`feat/ai-memory-akita`).                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PSTER-06` |    **Concluído**    | **Universal Auto-Compact & Startup Status**                                      | Entregue no PR #7 (`feat/universal-auto-compact-startup`).                                                                                                                                                                                                                                                                                                                                                                                     |
| `PSTER-07` |    **Concluído**    | **Hour Tracking / WakaTime**                                                     | Entregue no PR #8 (`feat/wakatime-hour-tracking`).                                                                                                                                                                                                                                                                                                                                                                                             |
| `PSTER-08` |    **Concluído**    | **Post-Quantum Hybrid Crypto & Sealed Audit Log**                                | Entregue: `X25519 + ML-KEM-768` + `Ed25519 + ML-DSA-65` nativo (OpenSSL 3.5 / Node 26), rotação de chaves, Policy assinada fail-closed e Sealed Audit Log unificado.                                                                                                                                                                                                                                                                           |
| `PSTER-09` |    **Concluído**    | **Native UI Studio & Database Diagrams**                                         | Entregue: `StudioArtifactReference` extensível por domínio + UI Studio inline no chat (variantes, Split Before/After, Diff Highlight, Break-UI, ícones offline, lint anti-slop) + DB Diagrams nativo (SQL/TypeORM/Prisma/Drizzle + Git ref diff, canvas ERD interativo, riscos de migração e SQL preview).                                                                                                                                     |
| `PSTER-10` |    **Concluído**    | **Collaborative Spatial Review & Collab Server** (canal do `PSTER-09`)           | Entregue: `apps/collab-server` standalone zero-knowledge (PQC `X25519+ML-KEM-768` + `Ed25519+ML-DSA-65` + `AES-256-GCM`, SQLite WAL, Dockerfile, convites one-time), `Settings -> Collab`, Collab Workspace com pins espaciais via botão direito + `Fork to Agent Chat` + aprovações, Contextual DB Diagram (tabelas tocadas + 1-hop FK) no chat e no UI Studio, MCP `harpia_collab_*` e suporte Mobile (`apps/mobile` e `apps/mobile-nitro`). |

---

## Concluídos

### `PSTER-01` — Multi-Root Workspaces

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #2: `feat/multi-root-workspaces`).
- **Entregue:**
  - `defaultWorktreeRepositories` em `harpia.json`, descoberta >8 repositórios com busca no composer e no painel direito.
  - Criação explícita com `0` worktrees (`repositories: []` / "Select none") + adição e remoção dinâmica de repositórios.
  - Proteção contra exclusão de commits não mergeados na branch padrão (agentes nunca podem forçar; humano tem _Force remove_ na UI).
  - Variáveis multi-repo (`HARPIA_WORKTREE_ROOT`, `HARPIA_WORKTREE_BRANCH`, `HARPIA_WORKTREE_REPOS`, `HARPIA_WORKTREE_ADDED_REPO`, `HARPIA_WORKTREE_REMOVED_REPO`) nos hooks de setup/settle.
  - Sync em tempo real (`workspace.subscribeTaskFolders`), badge compacto na sidebar e painel `Worktrees` dedicado.
  - Suite completa de MCP tools (`harpia_worktree_status`, `harpia_worktree_handoff`, `harpia_worktree_add_repo`, `harpia_worktree_remove_repo`, `harpia_worktree_rename_branch`), inclusive funcionando durante turnos ativos ACP/Antigravity.
- **Opcional futuro (só se sentir falta):** _Project Groups_ na sidebar para agrupar projetos independentes sob uma única entrada visual.

### `PSTER-02` — Secrets & Vault (Env Vars, API Keys, CLI Vault, Secret Shield & Managed Sudo)

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #3: `feat/secrets-vault`).
- **Entregue:**
  - Cofre cifrado AES-256-GCM sobre `ServerSecretStore` (`0600` local key + `HARPIA_VAULT_MASTER_KEY` para servidores remotos/headless) + driver nativo `local_vault` (`vault://...`) no `SecretResolver`.
  - Variáveis de ambiente com precedência `global -> project -> folder` (normalizando worktrees para o repo pai via `TaskFolderStore`) e importação em massa de `.env`.
  - API Keys Gateway (`bearer`, `header`, `basic`, `query`) com host allowlist, redirects manuais e scrubbing de corpo, headers e mensagens de erro.
  - CLI Vault com 12 presets (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`, `eas`, `vercel`, `supabase`, `kubectl`, `docker`, `custom`), `runWithSecrets`, `spawn(shell: false)`, subcommand allowlist e scrubbing de stdout/stderr.
  - Agent Secret Shield (`off`/`soft_scrub`/`strict`, `EnvSanitizationTier`, proteção de `.env`, SSH keys, arquivos do vault e symlinks), Managed Sudo em RAM com TTL e classificador bloqueando shells/destrutivos, Grants temporários e Audit Log com cadeia SHA-256 verificável.
  - CLI `harpia` (`vault`, `secrets`, `cli`, `http`, `sudo`), 5 MCP tools (`harpia_vault_*`), UI completa em `Settings -> Secrets` e catálogos i18n atualizados.

### `PSTER-03` — Project Policy & Guardrails (Policy Gate, Peer Guard & Governança Crítica)

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #4: `feat/project-policy-guardrails`).
- **Entregue:**
  - Engine determinística `ProjectPolicyEngine` (wildcards `*`/`?` em tempo linear anti-ReDoS, prefixos de caminho/comando, `contains:`, precedência `priority -> project -> deny > ask > allow`) + serviço Effect `ProjectPolicyService` sobre `ServerSecretStore`.
  - **Critical Settings Guard** (bloqueia/exige aprovação humana para alterações de agentes em `policy.*`, `vault.*`, `security.*`) e **Peer Guard** integrado ao `OrchestratorMcpService.delegateTask` (bloqueio de escalação para `full-access`, detecção de comandos Git destrutivos inclusive flags não contíguas e refspec `+`, aprovação obrigatória para delegação em peer remoto).
  - Fila de aprovações de uso único com TTL, revalidação de `deny` (nunca contornável por grant antigo), trilha de auditoria e instalador/verificador de hook `.git/hooks/pre-push` (com suporte a worktrees e validação de `HEAD`/`objects`).
  - UI em `Settings -> Sharing & access` (indexada na busca), extensão da CLI `harpia policy` (`rules`, `eval`, `approvals`, `approve`, `deny`, `hook-install`) e MCP tool `harpia_policy_check`.

### `PSTER-04` — Global Rules (`~/.agents/AGENTS.md` Sync & Settings UI)

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #5: `feat/global-rules-sync`).
- **Entregue:**
  - Serviço `GlobalRulesService` tendo `~/.agents/AGENTS.md` como fonte única de verdade (configurável via `HARPIA_GLOBAL_RULES_PATH` / `HARPIA_GLOBAL_RULES_HOME`), escrita atômica com limite de segurança de 512 KB e sincronização para 7 providers (`Claude Code`, `Codex`, `Cursor` com frontmatter `alwaysApply: true`, `Antigravity / Gemini`, `OpenCode`, `Kiro`, `Pi`).
  - Detecção de edição externa (`conflict`) via SHA-256 sem sobrescrita silenciosa, criação automática de backup `.harpia-backup` ao forçar sync, restauração de backup com proteção de symlinks e preservação nativa de symlinks apontando para a fonte canônica.
  - Editor Markdown em `Settings -> General` com proteção de rascunho não salvo em `localStorage` e diálogo de descarte, toggles por provider, status badges e CLI `harpia rules` (`status`, `show`, `sync`, `restore`).

### `PSTER-05` — AI Memory (Akita Provider & Multi-Root Auto-Link)

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #6: `feat/ai-memory-akita`).
- **Entregue:**
  - Contratos `aiMemory.*`, `AiMemoryService` (providers `disabled`, `akita_cli` via `ChildProcessSpawner`, `akita_http` via `HttpClient` com suporte a `vault://`/`op://` e token cifrado em `ServerSecretStore`, bloqueio de redirects 3xx) e CLI `harpia memory` (`status`, `link`, `query`).
  - Auto-link determinístico em `AiMemoryAutoLink` (`.ai-memory.toml` > `.git/config` preferindo `upstream` sobre `origin` > nome da pasta, com suporte a multi-root até 32 sub-repositórios, worktrees, WSL/Windows e overrides manuais por projeto).
  - Setup em 1 clique + teste de conexão + gestão de links em `Settings -> Tools` e painel nativo `AI Memory` na sidebar direita (`Open AI Memory` na Command Palette) para busca por raiz, sub-repo ou escopo global.

### `PSTER-06` — Universal Auto-Compact & Startup Status

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #7: `feat/universal-auto-compact-startup`).
- **Entregue:**
  - Settings por host `autoCompactEnabled` e `autoCompactThresholdPercent` (`50..98` ou padrão do provider) em `Settings -> Providers`, com `resolveAutoCompactThresholdTokens` refletindo na barra de contexto de todos os providers.
  - Delegação nativa sem conflito: **Claude Code** recebe `DISABLE_AUTO_COMPACT=1` ou `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (respeitando `autoCompactWindow`, env explícito do usuário e `--settings <arquivo>`, sem disparar `/compact` externo); **Codex** recebe `model_auto_compact_token_limit: 0` quando desabilitado; **Gemini CLI / Antigravity / Kiro / Pi / OpenCode / Cursor / Muse** usam `UniversalAutoCompactService` com detecção de `/compact` e `/compress` (Gemini CLI suportado nativamente no `AcpAdapterV2`) e proteções anti-loop (uso obsoleto, crescimento mínimo de +8%/10k tokens e cooldown de 2 turnos quando `afterTokenCount` é omitido).
  - Padronização de `startupPhase` (`launch` / `connecting` / `handshake` / `initializing`) no `AcpAdapterV2` e `CodexAdapterV2` (`thread/start`) + documentação arquitetural em `docs/internals/03_providers.md`.

### `PSTER-07` — Hour Tracking / WakaTime & Relay

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #8: `feat/wakatime-hour-tracking`).
- **Entregue:**
  - Serviço `WakaTimeService` com fila durável offline de até 500 heartbeats em `ServerSecretStore`, deduplicação configurável (30–300s), envio em lote (`heartbeats.bulk`), suporte a API Key (Basic), OAuth Bearer e `vault://`/`op://`, proteção contra redirect 3xx e cache de 5 min para `status_bar/today`.
  - Modo Relay determinístico com rotação ponderada por projeto para workspaces multi-root/remotos, `WakaTimeActivityWorker` registrando `ai coding` automaticamente nos turnos de agentes e CLI `harpia wakatime` (`status`, `heartbeat`, `flush`, `today`).
  - Configuração completa em `Settings -> Tools` e chip compacto de status na sidebar inferior quando ativo.

---

## P2 / P3 — Arquitetura Avançada & Épicos Grandes (Requerem Design no Harpia)

### `PSTER-08` — Post-Quantum Hybrid Cryptography & Sealed Audit Log

- **Objetivo:** Endurecer o armazenamento criptográfico do Vault (`PSTER-02`) e os logs de auditoria contra captura futura ("harvest now, decrypt later") e adulteração silenciosa.
- **O que precisa ser desenhado especificamente para o Harpia (Node/TypeScript):**
  - Avaliar primitivas PQC disponíveis e confiáveis no ecossistema Node/TS (ex: ML-KEM-768 + X25519 e ML-DSA-65 + Ed25519 com envelope versionado e fallback compatível).
  - Definir o formato de **Sealed Audit Log** append-only encadeado por HMAC + âncora assinada para eventos críticos do Vault e da Policy Gate.
- **Superfícies:** `apps/server/src/{auth,secrets}`, `packages/contracts`.

### `PSTER-09` — Native UI Studio & Database Diagrams

- **Objetivo:** Trazer um workbench visual de alta fidelidade para exploração/revisão de UI e diagramas/diff de banco de dados diretamente dentro do Harpia.
- **O que precisa ser desenhado especificamente para o Harpia:**
  - Aproveitar a infraestrutura existente de `apps/server/src/preview`, `apps/server/src/htmlRender` e MCP toolkits em vez de duplicar um motor paralelo.
  - **UI Studio:** preview fiel ao código fonte, exploração de variantes lado a lado, lint anti-slop, _Break-UI_ com fixtures adversariais e diff/verify.
  - **Database Diagrams:** introspecção offline (SQL DDL, TypeORM, Prisma, Drizzle) inclusive contra refs Git, análise determinística de risco de migração e canvas interativo de ERD / Before vs After.
- **Superfícies:** `packages/contracts`, `apps/server/src/{preview,htmlRender,mcp,cli}`, `apps/web`, `apps/desktop`.

### `PSTER-10` — Collaborative Spatial Review (Canal do `PSTER-09`)

- **Objetivo:** Permitir revisão colaborativa de time com pins/anotações espaciais e veredictos sobre previews do UI Studio e diagramas de DB.
- **Decisão aberta antes de implementar:** avaliar **se** e **como** construir isso aproveitando a infraestrutura que o Harpia já tem (`apps/server/src/cloud`, Harpia Connect, relay e guest shares) em vez de manter um servidor hub paralelo do zero.

---

## Itens do Backlog Original Removidos

- **~~Recently Deleted Workspaces (antigo `PSTER-09`)~~:** não faz sentido no modelo de threads/worktrees/settle/restore do Harpia.
- **~~ACP Quiet Turn Reliability (antigo `PSTER-11`)~~:** era bug específico do runtime ACP do Orca; no Harpia `packages/provider-acp` é outra arquitetura (bugs pontuais entram como fixes normais).
- **~~Linear Tasks Board & Fixes do Orca (antigo `PSTER-12`)~~:** o Harpia já possui integração Linear nativa completa em `packages/issue-tracker-linear` e `apps/web/src/components/issue` sem os bugs do Orca.
