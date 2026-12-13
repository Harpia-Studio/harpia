# PSTER Backlog — Port de Features (Orca & Harpia -> T3 Code)

> **Branch alvo:** `pster-main` (`t3code`)  
> **Fontes analisadas:**
>
> - `../orca` (`pster-main`, 139 commits autorais à frente de `upstream/main`)
> - `../harpia` (`main`, fork/evolução do Orca em Rust + Tauri v2)
>
> Este documento consolida exclusivamente features autorais de **João Pster** desenvolvidas no Orca e no Harpia, com análise de gap verificada no código atual do **T3 Code**.

---

## Diretrizes Arquiteturais para Implementação no T3 Code

Ao transformar itens deste backlog em planos e PRs na `pster-main`, seguir as convenções de [AGENTS.md](AGENTS.md):

- **Contratos primeiro:** mudanças de wire/RPC entram em `packages/contracts`, servindo `apps/server`, `packages/client-runtime`, `apps/web`, `apps/desktop`, `apps/mobile` e `apps/mobile-nitro`.
- **Serviços Effect no servidor:** regras de negócio em `apps/server` como Effect services (`Effect.fn("Service.operation")`) com handlers de transporte finos; capacidades acionáveis por humanos devem ficar acessíveis a CLI/MCP/scheduled tasks quando fizer sentido.
- **Permissões & remoto:** mutações de cliente via `createEnvironmentRpcCommand`, métodos protegidos declarados em `CLIENT_GUARDED_RPC_SCOPES` e suporte a conexões locais, remotas/relay e tunnel.
- **Superfícies & i18n:** verificar impacto em Web, Desktop, Mobile (`apps/mobile` e `apps/mobile-nitro`), command palette/keybindings e traduções (`apps/{web,mobile}/src/i18n/translations`).

---

## Resumo Executivo & Análise de Gap contra o T3 Code

| Área                        | O que já existe no T3 Code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | O que falta (Delta do Backlog)                                                                                                                                                                                                                                                                                                                                                        |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Multi-Repo / Workspaces** | [TaskFolders.ts](apps/server/src/workspace/TaskFolders.ts), [WorkspaceFolders.ts](apps/server/src/workspace/WorkspaceFolders.ts) e [project.ts](packages/contracts/src/project.ts) já suportam `trackedFolders` (até `PROJECT_TRACKED_FOLDERS_MAX = 128`, incluindo pastas externas absolutas), descoberta de sub-repos/`.code-workspace`, worktrees por thread (`TASK_FOLDER_DEFAULT_REPOSITORIES_MAX = 8`), `WorkspaceAddTaskFolderRepositoryInput`, `WorktreeLayoutCommand` (`t3.json`) e ícone/cor por projeto. | **Project Groups** na sidebar (com modo _"Show group as one project"_ e badge `Multi`), criação de **plain-folder multi-repo com 0 worktrees iniciais** + add/remove dinâmico de projetos, templates de pasta e prefixo de branch por grupo, descoberta/registro de worktrees externos, hooks de grupo com variáveis multi-repo e remoção segura/forçada cross-repo.                  |
| **Secrets & Vault**         | [SecretsSettings.tsx](apps/web/src/components/settings/SecretsSettings.tsx), [SecretResolver.ts](packages/secret-provider-core/src/server/SecretResolver.ts), `secret-provider-onepassword` (`op://`), [ServerSecretStore.ts](apps/server/src/auth/ServerSecretStore.ts) e [SecretRequests.ts](apps/server/src/secrets/SecretRequests.ts) (entrega pontual via `secret-ref:` / arquivo owner-only com TTL 24h).                                                                                                     | Vault local cifrado com escopos **Global / Project / Folder**, bulk `.env` import, **CLI Vault** (`t3 cli` / `t3 secrets` / `t3 sandbox` + perfis de cloud/SaaS e CLIs customizados), **API Keys Gateway** (proxy HTTP sem expor chaves ao agente), **Agent Secret Shield** (_Soft + Scrub_ e _Hard OS_, guardas de copy/move/delete e modal nativo de aprovação) e **Managed Sudo**. |
| **Policy & Governança**     | [ManagedPolicy.ts](apps/server/src/policy/ManagedPolicy.ts) cobre apenas política MDM estática de máquina.                                                                                                                                                                                                                                                                                                                                                                                                          | **Agent Policy Gate** por projeto (engine + broker + CLI + UI), **Governed Agent Control Plane** (grants single-use com TTL, Strong 2FA em chaves sensíveis e live audit logs) e **Peer Guard** anti-escalação.                                                                                                                                                                       |
| **Linear**                  | [LinearIssueTracker.ts](packages/issue-tracker-linear/src/server/LinearIssueTracker.ts) e UI completa de lista/detalhes/filtros/saved views em [IssuesPage.tsx](apps/web/src/components/issue/IssuesPage.tsx), [IssueDetailPanel.tsx](apps/web/src/components/issue/IssueDetailPanel.tsx), [IssueListFilterPickers.tsx](apps/web/src/components/issue/IssueListFilterPickers.tsx) e [issueSavedViews.ts](apps/web/src/components/issue/issueSavedViews.ts).                                                         | Visão **Board (Kanban)**, suporte/edição inline de **due-date** (inclusive no cancelamento com `Escape`), isolamento de credenciais por perfil/userData e seletor de host local vs remoto.                                                                                                                                                                                            |
| **Auto-Compact**            | `autoCompactWindow` existe no adapter Claude ([ClaudeAdapterV2.test.ts](apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts)) e `autoCompactionEnabled` no [provider-pi](packages/provider-pi/src/server/adapter.test.ts).                                                                                                                                                                                                                                                                            | Threshold configurável unificado de auto-compact para **todos os agentes**, por host, via UI, mais indicador `Starting <Agent>…` durante spawn/handshake.                                                                                                                                                                                                                             |
| **ACP Runtime**             | [AcpSessionRuntime.ts](packages/provider-acp/src/server/AcpSessionRuntime.ts) possui `startupRequestTimeout`, `sessionLoadTimeout` (`replay-idle`) e `cancelTimeout`, sem um quiet-timeout específico de prompt-reply.                                                                                                                                                                                                                                                                                              | Auditar e blindar turns ACP contra travamentos/timeouts falsos com chunks vazios ou background work vivo, garantindo reciclagem limpa após resposta final.                                                                                                                                                                                                                            |
| **Demais áreas**            | Sem equivalente nativo para AI Memory (Akita), Global Rules (`~/.agents/AGENTS.md` sync), Recently Deleted Workspaces, WakaTime, Managed Sudo, PQC/Sealed Audit, UI Studio/DB Diagrams ou Hub Collab.                                                                                                                                                                                                                                                                                                               | Port completo adaptado à arquitetura do T3 Code.                                                                                                                                                                                                                                                                                                                                      |

---

## Visão Geral por Prioridade

| ID         | Prioridade | Feature                                                                   | Origem        | Gap no T3 Code                                           |
| :--------- | :--------: | :------------------------------------------------------------------------ | :------------ | :------------------------------------------------------- |
| `PSTER-01` |   **P0**   | Multi-Root Workspaces & Project Groups                                    | Orca + Harpia | Médio (estender `TaskFolders` + criar Project Groups)    |
| `PSTER-02` |   **P0**   | Secrets & Vault (Scoped Vault, CLI Vault, API Keys & Agent Secret Shield) | Orca + Harpia | Grande (T3 tem 1Password ref + `ServerSecretStore` base) |
| `PSTER-03` |   **P1**   | Agent Policy Gate (Engine, Broker, CLI & Regras por Projeto)              | Harpia        | Grande (T3 só tem MDM global)                            |
| `PSTER-04` |   **P1**   | Managed Sudo Broker                                                       | Harpia        | Grande (T3 só tem `request_secret` manual)               |
| `PSTER-05` |   **P1**   | Governed Agent Control Plane & 2FA Approval Modal                         | Harpia        | Grande                                                   |
| `PSTER-06` |   **P1**   | Agent Self-Manage (`self-sleep`, pin) & Peer Guard Anti-Escalação         | Orca          | Médio (estender CLI/MCP e orquestração)                  |
| `PSTER-07` |   **P1**   | Global Rules (`~/.agents/AGENTS.md` Sync & Settings UI)                   | Orca          | Total (inexistente)                                      |
| `PSTER-08` |   **P2**   | AI Memory (Akita Provider & Multi-Root Auto-Link)                         | Orca + Harpia | Total (inexistente)                                      |
| `PSTER-09` |   **P2**   | Recently Deleted Workspaces (Lixeira & Recuperação)                       | Orca          | Total (inexistente)                                      |
| `PSTER-10` |   **P2**   | Native Chat Auto-Compact Universal & Startup Status (`Starting...`)       | Orca          | Parcial (só Claude/Pi têm compact)                       |
| `PSTER-11` |   **P2**   | ACP Quiet Turn Reliability                                                | Orca          | Pontual / Auditoria em `provider-acp`                    |
| `PSTER-12` |   **P2**   | Linear Tasks Board, Due-Date & Multi-Host Credentials                     | Orca          | Parcial (lista/saved views/detalhes já existem)          |
| `PSTER-13` |   **P2**   | Hour Tracking / WakaTime (Agent Tracking, Relay & OAuth)                  | Orca          | Total (inexistente)                                      |
| `PSTER-14` |   **P3**   | Post-Quantum Hybrid Cryptography & Sealed Audit Log                       | Harpia        | Total (inexistente)                                      |
| `PSTER-15` |   **P3**   | Native UI Studio & Database Diagrams                                      | Harpia        | Total (inexistente)                                      |
| `PSTER-16` |   **P3**   | Harpia Hub Server & E2EE Spatial Collab                                   | Harpia        | Total (inexistente)                                      |

---

## P0 — Críticas (Prioridade Máxima)

### `PSTER-01` — Multi-Root Workspaces & Project Groups

- **Origem:** Orca `pster-main` (commits `fa2bc2d83a7`, `a03e861bbff`, `cfe92b2f719`, `d343d45ad7f`, `51ab9f69a07`, `70057e98a52`, `8332cacdc1a`, `26ea22fc660`, `4b93d1dbbbd`, `ba8b158ec35`, `1d8a2001df7`) e Harpia (`crates/harpia-core/src/workspaces.rs`).
- **Referências externas:** `orca:src/shared/project/multi-repo-project.ts`, `harpia:crates/harpia-core/src/workspaces.rs`.
- **O que o T3 Code já tem:** [TaskFolders.ts](apps/server/src/workspace/TaskFolders.ts), [WorkspaceFolders.ts](apps/server/src/workspace/WorkspaceFolders.ts), [workspaceFolders.ts](packages/contracts/src/workspaceFolders.ts) e [project.ts](packages/contracts/src/project.ts) já suportam `trackedFolders` (até `PROJECT_TRACKED_FOLDERS_MAX = 128`, incluindo pastas externas absolutas), descoberta de sub-repos/`.code-workspace`, criação de worktrees por thread (`TASK_FOLDER_DEFAULT_REPOSITORIES_MAX = 8`), `WorkspaceAddTaskFolderRepositoryInput` e `WorktreeLayoutCommand` (`t3.json`).
- **Delta para implementar no T3 Code:**
  1. **Project Groups & Config:** Agrupar projetos independentes sob um _Project Group_ com nome, ícone, cor, template de pasta, prefixo de branch e lista de projetos padrão selecionados no composer.
  2. **Sidebar "Show group as one project":** Opção para colapsar os projetos membros de um grupo sob uma única entrada na sidebar (inclusive para grupos de 1 projeto), mantendo visibilidade unificada das threads/worktrees, entrada única em Settings e badge `Multi`.
  3. **Plain-folder multi-repo (0 worktrees iniciais):** Permitir criar workspace multi-root vazio/plain-folder e adicionar ou remover repositórios membros dinamicamente depois (`create-multi` e `--folder-path` no CLI + UI no painel do workspace).
  4. **Descoberta nativa & registro de membros:** Detectar worktrees já existentes em pastas multi-repo, registrar membros faltantes e manter visibilidade consistente em servidores remotos / relay.
  5. **Hooks de Grupo & Variáveis de Ambiente:** Passar contexto completo (`WORKSPACE_DIR`, `WORKSPACE_REPOS`, `WORKSPACE_ADDED_REPO`) nos hooks de setup, add-repo e archive.
  6. **Remoção Segura e Remoção Forçada:** Checar working tree suja / commits fora da base em todos os repos do workspace antes de remover, tratar file locks no Windows + desvincular symlinks/junctions internos antes de apagar, overlay único de deleção na sidebar e _Force Remove_ com confirmação explícita.
- **Superfícies:** `packages/contracts`, `apps/server/src/workspace` + `apps/server/src/cli`, `packages/client-runtime`, `apps/web` (Sidebar, Settings do Grupo, Workspace Composer), `apps/mobile` e `apps/mobile-nitro`.

---

### `PSTER-02` — Secrets & Vault (Scoped Vault, CLI Vault, API Keys & Agent Secret Shield)

- **Origem:** Orca `pster-main` (commits `f2ce9ad208f`, `efc312f798a`, `6f2876d591d`, `96e61ed48bd`, `a435fcc11b9`, `8919f40c069`, `3d54bf1d1fe`, `3f1c6033e62`, `142f6899192`, `1b0ed3ae6d5`, `ab0377cdcfe`, `b69f48a8c65`, `a01ef93a7bb`, `075cf31ace1`) e Harpia (`crates/harpia-vault/src/{secrets,cli_vault,shield,api_keys,sealing}.rs`).
- **Referências externas:**
  - `orca:src/shared/agent-secrets/` (`vault-scope.ts`, `dotenv-secret-extract.ts`, `agent-secret-sandbox.ts`, `agent-secret-approval-types.ts`)
  - `orca:src/shared/cli-vault/` (`cli-vault-policy.ts`, `cli-vault-providers.ts`, `project-secrets-agent-types.ts`)
  - `harpia:crates/harpia-vault/src/` (`secrets.rs`, `cli_vault.rs`, `shield.rs`, `api_keys.rs`, `sealing.rs`)
- **O que o T3 Code já tem:** [SecretsSettings.tsx](apps/web/src/components/settings/SecretsSettings.tsx), [SecretResolver.ts](packages/secret-provider-core/src/server/SecretResolver.ts) (`secret-provider-onepassword` / `op://`), [ServerSecretStore.ts](apps/server/src/auth/ServerSecretStore.ts) e [SecretRequests.ts](apps/server/src/secrets/SecretRequests.ts) (entrega pontual via `secret-ref:` / arquivo owner-only com TTL de 24h), além de [mcpServerSecrets.ts](apps/server/src/mcpServerSecrets.ts).
- **Delta para implementar no T3 Code:**
  1. **Local Sealed Secrets Vault com Escopos:** Armazenamento criptografado em repouso (`AES-256-GCM` / keychain do SO) com precedência **Global -> Project -> Folder**, agrupamento na UI, ações em lote e **Bulk `.env` Import**.
  2. **CLI Vault & Proxy Autenticado:** Subcomandos no CLI do T3 (`t3 cli`, `t3 secrets`, `t3 sandbox`) que executam CLIs de cloud/SaaS (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`, `eas`, etc.) e **CLIs customizados** injetando credenciais no processo filho **sem expor os valores brutos ao agente** (inclui editor de perfis CLI, resync e fix de fluxos como AWS SSO).
  3. **API Keys Gateway com Escopos:** Proxy HTTP local/loopback para injeção de API keys (com escopos Global / Project / Folder e UI agrupada) sem expor tokens brutos ao processo do agente.
  4. **Agent Secret Shield (Proteção Híbrida de Arquivos & Env):**
     - **Modo Soft + Scrub:** Oculta/mascara `.env`, chaves SSH e arquivos sensíveis nos env/outputs/tool calls do agente.
     - **Modo Hard OS:** Isolamento cirúrgico no nível do sistema operacional / sandbox de processo, com rollback seguro de registry e hooks ao desativar.
     - **File Guards & Aprovação Humana:** Guardas contra leitura, cópia, movimentação, deleção ou symlinks em arquivos protegidos, com **modal nativo de aprovação** e notificações desktop.
  5. **Skill & Guia Integrado:** Skill/documentação automática ensinando agentes a usarem `t3 cli` / `t3 secrets` em vez de tentar ler `.env`.
- **Superfícies:** `packages/contracts`, `apps/server/src/secrets` + `apps/server/src/cli`, `apps/desktop` (modal nativo/notificações), `apps/web` (página unificada Secrets & Vault + card/modal `?` de Shield), `apps/mobile` e `apps/mobile-nitro` (aprovações remotas).

---

## P1 — Segurança, Governança e Produtividade de Agentes

### `PSTER-03` — Agent Policy Gate

- **Origem:** Harpia (commits `830132ba`, `4389c294`; `harpia:crates/harpia-core/src/policy_gate.rs`).
- **O que o T3 Code já tem:** [ManagedPolicy.ts](apps/server/src/policy/ManagedPolicy.ts) aplica apenas restrições corporativas globais de máquina.
- **Delta para implementar no T3 Code:**
  - Engine determinística de políticas **por projeto e global** avaliando operações de agente (leitura/escrita de arquivos, comandos shell, git push/reset, rede).
  - Broker de avaliação + instalação/geração de snippets de hooks por repo, status de _Repo Trust Gate_, audit entries e fila de aprovações pendentes (`PendingPolicyApproval`) na UI e CLI.
- **Superfícies:** `packages/contracts`, `apps/server/src/policy` + `apps/server/src/cli`, `apps/web` (Settings + modal de aprovação), `apps/mobile`.

### `PSTER-04` — Managed Sudo Broker

- **Origem:** Harpia (commit `41262a19`; `harpia:crates/harpia-vault/src/managed_sudo.rs`).
- **O que o T3 Code já tem:** [SecretRequests.ts](apps/server/src/secrets/SecretRequests.ts) permite entrega manual via arquivo (`delivery: "file"`) para `sudo -S`, sem cofre de sessão, classificador de risco nem regras cifradas.
- **Delta para implementar no T3 Code:**
  - Cofre cifrado exclusivo para credenciais/sessão de `sudo` (AEAD com zeroize em memória).
  - Classificador de comandos (`SudoCommandClass`), regras por projeto/comando (allowlist temporária ou uso único), modal dedicado de aprovação humana e log de auditoria selado.
- **Superfícies:** `packages/contracts`, `apps/server/src/secrets` + `apps/server/src/cli`, `apps/desktop`, `apps/web`, `apps/mobile`.

### `PSTER-05` — Governed Agent Control Plane & 2FA Approval Modal

- **Origem:** Harpia (commits `436f824a`, `cf16bf9f`, `a74c2893`, `077c5b1f`; `harpia:crates/harpia-core/src/agent_control.rs`).
- **O que o T3 Code já tem:** Aprovações de execução por turno/provider, mas sem grants single-use com TTL unificados nem gate de Strong 2FA para mudanças em settings críticas.
- **Delta para implementar no T3 Code:**
  - Control plane governado unificando CLI, MCP e bridge UI com **grants single-use com expiração** (`DEFAULT_APPROVAL_TTL_MS`, `DEFAULT_GRANT_TTL_MS`).
  - Gate de **Strong 2FA / aprovação explícita** sempre que um agente tentar alterar chaves sensíveis (`security.*`, `vault.*`, `policy.*`, etc.).
  - Painel de **CLI & MCP Audit Logs** ao vivo acessível rapidamente nas Settings.
- **Superfícies:** `packages/contracts`, `apps/server/src/mcp` + `apps/server/src/cli`, `apps/web`, `apps/desktop`, `apps/mobile`.

### `PSTER-06` — Agent Self-Manage (`self-sleep`, pin) & Peer Guard Anti-Escalação

- **Origem:** Orca `pster-main` (commits `43b22f03e9a`, `ef6588c33a9`, `e5b7758a88a`, `cf9548305a2`, `56c4a5854d8`, `0a6b2e505c7`, `60b51f60172`, `96ec4b0eae5`, `1329087f02d`).
- **O que o T3 Code já tem:** CLI em [apps/server/src/cli](apps/server/src/cli) e orquestração multi-agente/peer handoff, mas sem auto-sleep de workspace pela identidade da sessão nem firewall anti-escalação em mensagens entre agentes.
- **Delta para implementar no T3 Code:**
  - Comandos para agentes gerenciarem o próprio workspace (sleep/archive/pin) resolvendo o alvo diretamente pela identidade da sessão/terminal (com cache de catálogo e fast-path).
  - **Peer Guard anti-escalação:** Inspecionar payloads entre agentes/workers (incluindo relay remoto e scanner de comandos git destrutivos), exigir aprovação humana quando um agente tentar escalar privilégios via outro agente e re-verificar admissão após aprovação.
- **Superfícies:** `packages/contracts`, `apps/server/src/cli` + `apps/server/src/orchestration-v2` + `apps/server/src/peer`, `apps/web` (aprovações).

### `PSTER-07` — Global Rules (`~/.agents/AGENTS.md` Sync & Settings UI)

- **Origem:** Orca `pster-main` (commits `23fa64927ba`, `9c2871f8374`..`54537450c8d`; `orca:src/shared/global-rules/`).
- **O que o T3 Code já tem:** Lê `AGENTS.md` por projeto/ancestral nos providers, mas não oferece editor nem sincronização global centralizada.
- **Delta para implementar no T3 Code:**
  - Fonte única em `~/.agents/AGENTS.md` sincronizada de forma agent-agnostic para todos os providers suportados (Claude, Codex, Cursor, Gemini, Antigravity, OpenCode, etc.).
  - UI dedicada em Settings com detecção de conflito, escrita atômica, crash-recovery, preservação de symlinks e proteção contra perda de rascunhos.
- **Superfícies:** `packages/contracts`, `apps/server`, `apps/web` (Settings), `apps/mobile`.

---

## P2 — Qualidade de Vida, Memória, Tracking & Runtime

### `PSTER-08` — AI Memory (Akita Provider & Multi-Root Auto-Link)

- **Origem:** Orca `pster-main` (commits `ebf723e85c2`, `f8f72c894f5`, `f12f2785d95`, `8b1305de289`, `3e00dfb02a2`, `a87f84d0d43`, `097879d2d13`, `14040c16812`, `bfbe76f854e`; `orca:src/shared/ai-memory/`) e Harpia (`harpia:crates/harpia-core/src/extensions.rs`).
- **O que o T3 Code já tem:** Sem integração nativa de memória persistente externa por projeto.
- **Delta para implementar no T3 Code:**
  - Arquitetura plugável de **AI Memory** (provider Akita inicial), painel na sidebar direita, teste de conexão e setup em 1 clique (com auto-detecção de bearer token local e tokens selados vinculados à URL do servidor).
  - Auto-link nativo de projetos por `.ai-memory.toml` (com parser TOML seguro para multiline), `git remote` e nome da pasta, com suporte a **multi-root**, servidores remotos via RPC e hosts WSL.
- **Superfícies:** `packages/contracts`, `apps/server`, `packages/client-runtime`, `apps/web` (Right Sidebar + Settings), `apps/mobile`.

### `PSTER-09` — Recently Deleted Workspaces (Lixeira & Recuperação)

- **Origem:** Orca `pster-main` (commits `e754429891a`, `b909a9e56d9`, `3dc34d2f345`, `43b35f66724`, `ddeeac8603a`, `d6134fbcfc0`; `orca:src/shared/workspace/deleted-workspaces.ts`).
- **O que o T3 Code já tem:** Remoção definitiva de worktree/thread sem histórico recuperável.
- **Delta para implementar no T3 Code:**
  - Registro persistente dos últimos N workspaces/worktrees removidos (limite configurável `10/20/30/50/100`, padrão `50`, em Settings -> Workspace Cleanup).
  - UI acessível no header e menus de Projetos para inspecionar e restaurar workspace/branch/histórico com segurança.
- **Superfícies:** `packages/contracts`, `apps/server/src/workspace` + `apps/server/src/persistence`, `apps/web` (Sidebar + Settings), `apps/mobile`.

### `PSTER-10` — Native Chat Auto-Compact Universal & Startup Status (`Starting <Agent>…`)

- **Origem:** Orca `pster-main` (commits `96cbcbfc366`, `6d2cf904c88`, `5063c9438cb`, `bf41eddcdbd`).
- **O que o T3 Code já tem:** `autoCompactWindow` apenas no adapter Claude ([ClaudeAdapterV2.test.ts](apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts)) e `autoCompactionEnabled` no [provider-pi](packages/provider-pi/src/server/adapter.test.ts).
- **Delta para implementar no T3 Code:**
  - Threshold configurável de auto-compact para **todos os agentes** com tracking de escritas pendentes por host (local e remoto).
  - Estado visual explícito `Starting <Agent>…` durante spawn e handshake inicial antes de entrar em _Waiting_.
- **Superfícies:** `packages/contracts`, `apps/server/src/provider` + adapters (`packages/provider-*`), `apps/web`, `apps/mobile`, `apps/mobile-nitro`.

### `PSTER-11` — ACP Quiet Turn Reliability

- **Origem:** Orca `pster-main` (commits `a636f2f1b02`, `eb8f33c27a5`).
- **O que o T3 Code já tem:** Runtime ACP em [AcpSessionRuntime.ts](packages/provider-acp/src/server/AcpSessionRuntime.ts) (com `startupRequestTimeout`, `sessionLoadTimeout`/`replay-idle` e `cancelTimeout`, sem quiet-timeout dedicado de prompt-reply).
- **Delta para implementar no T3 Code:**
  - Auditar o ciclo de vida de prompt/turn em `packages/provider-acp` para garantir que chunks vazios de keepalive ou background work vivo não causem timeout falso, e que turns quietos após resposta final sejam finalizados/reciclados de forma determinística (com testes de regressão em `packages/provider-acp`).
- **Superfícies:** `packages/provider-acp`.

### `PSTER-12` — Linear Tasks Board, Due-Date & Multi-Host Credentials

- **Origem:** Orca `pster-main` (commits `3a5a8d6d264`, `e20c4a283fc`, `9b0544f39db`, `3d563e4c8f1`..`dec4bbece4a`).
- **O que o T3 Code já tem:** [LinearIssueTracker.ts](packages/issue-tracker-linear/src/server/LinearIssueTracker.ts) e uma UI de lista completa em [IssuesPage.tsx](apps/web/src/components/issue/IssuesPage.tsx), [IssueDetailPanel.tsx](apps/web/src/components/issue/IssueDetailPanel.tsx), [IssueListFilterPickers.tsx](apps/web/src/components/issue/IssueListFilterPickers.tsx) e [issueSavedViews.ts](apps/web/src/components/issue/issueSavedViews.ts) (incluindo comentários e links com threads).
- **Delta para implementar no T3 Code:**
  - Visão **Board (Kanban)** ao lado da visualização em lista já existente em `IssuesPage.tsx`.
  - Suporte completo a **due-date** no `issue-tracker-linear` e edição inline com cancelamento por `Escape` + melhorias de IME.
  - Isolamento de credenciais Linear por perfil/userData e seletor de host local vs remoto.
- **Superfícies:** `packages/issue-tracker-linear`, `packages/contracts`, `apps/server/src/issue`, `apps/web/src/components/issue`, `apps/mobile`.

### `PSTER-13` — Hour Tracking / WakaTime

- **Origem:** Orca `pster-main` (commits `1c845bc323a`, `c1ef611d3e2`, `45a6299c962`, `c28ba9f10cb`, `05affa559e7`, `b4da537279c`, `dadc14fe4ca`, `e8394808334`, `2889d1d3aab`..`50e93c18d4b`; `orca:src/main/wakatime/`).
- **O que o T3 Code já tem:** Sem integração de time tracking.
- **Delta para implementar no T3 Code:**
  - Serviço de heartbeats com fila durável offline, health check e tracking contínuo enquanto agentes estão ativos ou usuário interage no editor/chat.
  - **Modo Relay:** seleção de projetos específicos, intervalos dinâmicos (>= 30s), rotação orgânica e pesos por projeto primário, além de **Personal OAuth token** para exibir horas de hoje na status bar e suporte a workspaces remotos/multi-root.
- **Superfícies:** `packages/contracts`, `apps/server`, `packages/client-runtime`, `apps/web` (Status Bar + Settings).

---

## P3 — Criptografia Avançada, Colaboração e Ferramentas Visuais (Harpia)

### `PSTER-14` — Post-Quantum Hybrid Cryptography & Sealed Audit Log

- **Origem:** Harpia (commit `c979877d`; `harpia:crates/harpia-vault/src/{pqc,sealing,audit}.rs`).
- **O que o T3 Code já tem:** Armazenamento owner-only em [ServerSecretStore.ts](apps/server/src/auth/ServerSecretStore.ts) e signing clássico em [apps/server/src/auth](apps/server/src/auth).
- **Delta para implementar no T3 Code:**
  - Envelope v2 crypto-agile (`XChaCha20-Poly1305` / `AES-256-GCM`) com **criptografia híbrida pós-quântica** (`X-Wing`: `X25519 + ML-KEM-768` / FIPS 203 e assinaturas `Ed25519 + ML-DSA-65` / FIPS 204 + `HKDF-SHA384`) com fallback compatível.
  - **SealedAuditLog v2** append-only encadeado por `HMAC-SHA384` + âncora assinada (`Ed25519 + ML-DSA-65`) para detectar adulteração/truncamento, e **3-tier `EnvSanitizationTier`** unificado entre PTYs, agentes, hooks e CLI Vault.
- **Superfícies:** `apps/server/src/auth`, `apps/server/src/secrets`, `apps/server/src/terminal`, `packages/contracts`.

### `PSTER-15` — Native UI Studio & Database Diagrams

- **Origem:** Harpia (commits `70776bd9`, `57821691`, `d8539237`; `harpia:crates/harpia-core/src/{ui_studio,ui_source_fidelity,db_diagram}.rs`).
- **O que o T3 Code já tem:** Preview web e renderização de HTML ([apps/server/src/preview](apps/server/src/preview), [apps/server/src/htmlRender](apps/server/src/htmlRender)), sem workbench dedicado de UI nem introspectores de schema.
- **Delta para implementar no T3 Code:**
  - **UI Studio:** Renderização fiel ao código fonte (bundling ao vivo com `fileOverrides`, extração de ícones TTF/Lucide), variantes paralelas (_Explore_), linter determinístico anti-slop, _wiring-preservation snapshot/compare_, gerador de fixtures adversariais (_Break-UI_) e patching cirúrgico com side-by-side Split/Diff/Verify.
  - **Database Diagrams:** Introspecção multi-formato offline (SQL DDL, TypeORM, Prisma, Drizzle, JSON) inclusive contra **refs Git**, análise determinística de risco de migração + preview DDL e canvas interativo de ERD / schema diff Before vs After.
- **Superfícies:** `packages/contracts`, `apps/server` + `apps/server/src/mcp` + `apps/server/src/cli`, `apps/web` (Workbench), `apps/desktop`.

### `PSTER-16` — Harpia Hub Server & E2EE Spatial Collab

- **Origem:** Harpia (commits `9f1b9ba1`, `087e6962`, `d9424e07`; `harpia:crates/harpia-hub/src/`).
- **O que o T3 Code já tem:** `t3` relay e peer links ([apps/server/src/peer](apps/server/src/peer), [apps/server/src/cloud](apps/server/src/cloud)) para acesso remoto individual, sem servidor colaborativo de revisão de time.
- **Delta para implementar no T3 Code:**
  - Hub de colaboração de time com invites (senha opcional), tópicos E2EE com handshake híbrido PQC (`X25519 + ML-KEM-1024`, assinaturas `Ed25519 + ML-DSA-87`, `HKDF-SHA384`) e proxy transparente.
  - **Revisão Espacial:** Pins e regiões anotadas diretamente sobre previews de UI Studio e diagramas de DB, com veredictos assinados (_Approve_ vs _Request Revision_).
- **Superfícies:** `packages/contracts`, `apps/server`, `apps/web`, `apps/desktop`, `apps/mobile`.
