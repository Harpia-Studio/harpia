# PSTER Backlog — Features Autorais para o T3 Code

> **Branch alvo:** `pster-main` (`t3code`)  
> **Princípio:** cada item abaixo descreve o **objetivo e o encaixe nativo no T3 Code** — aproveitando contratos, serviços Effect, MCP autenticado por thread, CLI `t3`, `SecretResolver`, `SecretRequests`, `ManagedPolicy`, T3 Connect e múltiplas superfícies (Web, Desktop, Mobile) — em vez de portar detalhes internos de implementação do Orca ou do Harpia.

---

## Diretrizes Arquiteturais (T3 Code)

Ao transformar itens deste backlog em planos e PRs (via branch isolada a partir de `upstream/main`, merge `--no-ff` em `pster-main`), seguir [AGENTS.md](AGENTS.md) e [FORK_WORKFLOW.md](FORK_WORKFLOW.md):

- **Contratos primeiro:** mudanças de wire/RPC entram em `packages/contracts` para manter `apps/server`, `packages/client-runtime`, `apps/web`, `apps/desktop`, `apps/mobile` e `apps/mobile-nitro` alinhados.
- **Serviços Effect no servidor:** regras de negócio vivem em serviços Effect (`Effect.fn("Service.operation")`) com handlers de transporte finos; capacidades acionáveis por humanos ficam acessíveis via CLI/MCP/scheduled tasks quando fizer sentido.
- **Remote-ready & permissões:** mutações de cliente usam `createEnvironmentRpcCommand` e `CLIENT_GUARDED_RPC_SCOPES`; tudo deve funcionar localmente, via Tailscale/remoto e via T3 Connect (incluindo servidores headless sem interface gráfica).
- **Superfícies & i18n:** verificar impacto em Web, Desktop, Mobile (`apps/mobile` e `apps/mobile-nitro`), command palette/keybindings e traduções (`apps/{web,mobile}/src/i18n/translations`).

---

## Visão Geral

| ID         | Status / Prioridade | Feature                                                                          | Encaixe nativo no T3 Code                                                                |
| :--------- | :-----------------: | :------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------- |
| `PSTER-01` |    **Concluído**    | **Multi-Root Workspaces**                                                        | Entregue no PR #2 (`feat/multi-root-workspaces`).                                        |
| `PSTER-02` |  **P0 (Próximo)**   | **Secrets & Vault** (Env Vars, API Keys, CLI Vault, Secret Shield, Managed Sudo) | Estende `ServerSecretStore`, `SecretResolver`, `SecretRequests` e `Settings -> Secrets`. |
| `PSTER-03` |       **P1**        | **Project Policy & Guardrails** (Policy Gate, Peer Guard & Governança Crítica)   | Estende `ManagedPolicy`, orquestração multi-agente/peer links e aprovações nativas.      |
| `PSTER-04` |       **P1**        | **Global Rules (`~/.agents/AGENTS.md` Sync)**                                    | Novo serviço de sync + seção dedicada em `Settings`.                                     |
| `PSTER-05` |       **P2**        | **AI Memory (Akita)**                                                            | Provider plugável + painel na sidebar direita + auto-link multi-root/remoto.             |
| `PSTER-06` |       **P2**        | **Universal Auto-Compact & Startup Status**                                      | Unifica `autoCompactThreshold` e `startupPhase` já parciais nos adapters/client-runtime. |
| `PSTER-07` |       **P2**        | **Hour Tracking / WakaTime**                                                     | Serviço de heartbeats offline + modo Relay multi-repo + status bar.                      |
| `PSTER-08` | **P2/P3 (Design)**  | **Post-Quantum Hybrid Crypto & Sealed Audit Log**                                | Estudo e design de envelope PQC + audit log encadeado em TypeScript/Node sobre o Vault.  |
| `PSTER-09` |   **P3 (Épico)**    | **Native UI Studio & Database Diagrams**                                         | Workbench sobre `preview` / `htmlRender` / MCP + introspecção offline de schemas.        |
| `PSTER-10` |  **P3 (Avaliar)**   | **Collaborative Spatial Review** (canal do `PSTER-09`)                           | Avaliar construção sobre T3 Connect / relay / guest shares em vez de hub paralelo.       |

---

## Concluídos

### `PSTER-01` — Multi-Root Workspaces

- **Status:** Concluído e mergeado em `pster-main` (Draft PR #2: `feat/multi-root-workspaces`).
- **Entregue:**
  - `defaultWorktreeRepositories` em `t3.json`, descoberta >8 repositórios com busca no composer e no painel direito.
  - Criação explícita com `0` worktrees (`repositories: []` / "Select none") + adição e remoção dinâmica de repositórios.
  - Proteção contra exclusão de commits não mergeados na branch padrão (agentes nunca podem forçar; humano tem _Force remove_ na UI).
  - Variáveis multi-repo (`T3CODE_WORKTREE_ROOT`, `T3CODE_WORKTREE_BRANCH`, `T3CODE_WORKTREE_REPOS`, `T3CODE_WORKTREE_ADDED_REPO`, `T3CODE_WORKTREE_REMOVED_REPO`) nos hooks de setup/settle.
  - Sync em tempo real (`workspace.subscribeTaskFolders`), badge compacto na sidebar e painel `Worktrees` dedicado.
  - Suite completa de MCP tools (`t3_worktree_status`, `t3_worktree_handoff`, `t3_worktree_add_repo`, `t3_worktree_remove_repo`, `t3_worktree_rename_branch`), inclusive funcionando durante turnos ativos ACP/Antigravity.
- **Opcional futuro (só se sentir falta):** _Project Groups_ na sidebar para agrupar projetos independentes sob uma única entrada visual.

---

## P0 — Prioridade Máxima (Próximo)

### `PSTER-02` — Secrets & Vault (Env Vars, API Keys, CLI Vault, Secret Shield & Managed Sudo)

- **Objetivo:** Permitir salvar e gerenciar **variáveis de ambiente**, **chaves de API**, **conexões CLI** e credenciais privilegiadas (`sudo`) de forma cifrada e segura no T3 Code, para que agentes consigam executar tarefas reais sem nunca ler ou vazar valores brutos.
- **O que o T3 Code já oferece como fundação:**
  - [ServerSecretStore.ts](apps/server/src/auth/ServerSecretStore.ts): diretório `0o700` com escrita atômica.
  - [SecretResolver.ts](packages/secret-provider-core/src/server/SecretResolver.ts) e [SecretsSettings.tsx](apps/web/src/components/settings/SecretsSettings.tsx): arquitetura plugável de Secret Providers (hoje `1Password`) e UI em `Settings -> Secrets` já preparada para ambientes remotos.
  - [SecretRequests.ts](apps/server/src/secrets/SecretRequests.ts): cards interativos multi-surface (Web, Desktop, Mobile) e entrega sem vazar no transcript (`secret-ref:` e arquivo `0o600`).
  - `apps/server/src/cli` + `apps/server/src/mcp/toolkits`: CLI nativo `t3` e MCP autenticado por thread.
- **Entrega em fases:**
  - **Fase 1 — Core Vault (Env Vars + API Keys + CLI Vault):**
    1. **Vault cifrado no servidor:** criptografia em repouso (`AES-256-GCM`) sobre `ServerSecretStore`, com chave mestra protegida no keychain do SO no desktop e fallback seguro (`0o600` / env) para servidores remotos/headless. Exposto também como driver nativo `local_vault` no `SecretResolver` do T3.
    2. **Env Vars com escopo:** precedência **Global → Projeto → Pasta/Sub-repo** (essencial para projetos multi-root como `bidchex-repos`), ações em lote e **importação em massa de `.env`**.
    3. **Conexões CLI (CLI Vault):** perfis prontos para CLIs de cloud/SaaS (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`, `eas`, `vercel`, `supabase`, `kubectl`, `docker`, etc.) + **CLIs customizados**. Execução via `t3 cli <perfil> -- <args>` e `t3 secrets run -- <cmd>`, injetando credenciais apenas no processo filho e aplicando scrubbing de saída para não vazar tokens ao agente.
    4. **Chaves de API (API Keys Gateway):** cadastro de chaves por escopo e execução HTTP autenticada (`t3 http` / proxy loopback / MCP tool) onde o servidor T3 injeta headers/auth sem nunca entregar a chave bruta ao modelo.
    5. **Descoberta para agentes & UI unificada:** MCP tools de leitura segura (somente nomes/escopos/perfis disponíveis, nunca valores) + abas unificadas dentro de `Settings -> Secrets` (Web, Desktop, remoto).
  - **Fase 2 — Proteção Ativa (`Agent Secret Shield` & `Managed Sudo`):**
    1. **Agent Secret Shield:**
       - **Scrubbing unificado (`EnvSanitizationTier`):** sanitização consistente de variáveis/outputs em PTYs, hooks, agentes e CLI Vault.
       - **Proteção de arquivos sensíveis:** impedir leitura/cópia/movimentação/deleção/symlink de `.env`, chaves SSH e arquivos protegidos (modo _Soft + Scrub_ e isolamento mais forte no SO quando disponível), com pedido de aprovação humana via card nativo do T3 (Web/Desktop/Mobile).
    2. **Managed Sudo:** estender o fluxo de `request_secret` (`delivery: "file"`) com cofre cifrado de sessão (zeroize em memória), classificador de risco de comandos (`SudoCommandClass`), regras temporárias/uso único por projeto e aprovação humana.
  - **Fase 3 — Grants & Audit Log do Vault:**
    - Grants single-use com TTL para uso de segredos/perfis sensíveis, confirmação reforçada para alterar/exportar segredos e painel ao vivo de **Vault & CLI Audit Logs** em Settings.
- **Superfícies:** `packages/contracts`, `packages/secret-provider-core`, `apps/server/src/{secrets,auth,cli,mcp}`, `packages/client-runtime`, `apps/web` (`Settings -> Secrets` + cards de aprovação), `apps/desktop`, `apps/mobile` e `apps/mobile-nitro`.

---

## P1 — Governança e Produtividade de Agentes

### `PSTER-03` — Project Policy & Guardrails (Policy Gate, Peer Guard & Governança Crítica)

- **Objetivo:** Separar claramente **políticas de comportamento de agentes** da camada de segredos (`PSTER-02`), garantindo limites determinísticos por projeto e impedindo escalação de privilégios entre agentes.
- **O que o T3 Code já tem:** [ManagedPolicy.ts](apps/server/src/policy/ManagedPolicy.ts) cobre política MDM global de máquina; `t3_thread_organize` já resolve auto-gestão básica de threads (settle/snooze/pin/archive).
- **Delta no T3 Code:**
  1. **Project Policy Gate:** engine determinística de regras globais e por projeto avaliando ações de agentes (escrita em caminhos sensíveis, comandos shell, `git push`/`reset --hard`, acessos de rede), com fila de aprovações pendentes na UI/Mobile e geração/status de guard hooks por repo.
  2. **Peer Guard anti-escalação:** inspecionar delegações, mensagens entre agentes/subagentes e peer links remotos (incluindo comandos git destrutivos), exigindo aprovação humana explícita quando um agente tentar escalar privilégios por meio de outro agente e revalidando a admissão após aprovação.
  3. **Proteção de settings críticas:** exigir aprovação reforçada / confirmação explícita para qualquer tentativa de agente alterar configurações de segurança (`policy.*`, `vault.*`, `security.*`).
  4. **Auto-gestão complementar (se necessário):** cobrir apenas lacunas reais que `t3_thread_organize` ainda não exponha para a sessão atual.
- **Superfícies:** `packages/contracts`, `apps/server/src/{policy,orchestration-v2,peer,mcp,cli}`, `apps/web`, `apps/mobile`.

### `PSTER-04` — Global Rules (`~/.agents/AGENTS.md` Sync & Settings UI)

- **Objetivo:** Manter uma única fonte global de instruções em `~/.agents/AGENTS.md` sincronizada automaticamente para todos os providers suportados (Claude, Codex, Cursor, Antigravity, OpenCode, etc.), sem duplicação manual.
- **Delta no T3 Code:**
  - Serviço de sincronização agent-agnostic no servidor com escrita atômica, detecção de conflito, preservação de symlinks e recuperação segura.
  - Editor e status de sincronização em `Settings` (com proteção contra perda de rascunhos).
- **Superfícies:** `packages/contracts`, `apps/server`, `apps/web` (`Settings`), `apps/mobile`.

---

## P2 — Memória, Runtime & Qualidade de Vida

### `PSTER-05` — AI Memory (Akita Provider & Multi-Root Auto-Link)

- **Objetivo:** Integrar memória persistente externa por projeto (provider inicial: Akita) diretamente na interface do T3 Code, inclusive para workspaces multi-root e servidores remotos.
- **Delta no T3 Code:**
  - Arquitetura plugável de AI Memory com setup em 1 clique, teste de conexão e credenciais guardadas via `PSTER-02` (Vault).
  - Auto-link por `.ai-memory.toml`, `git remote` e pasta, com suporte a multi-root, servidores remotos e WSL.
  - Painel dedicado na sidebar direita + configuração em `Settings`.
- **Superfícies:** `packages/contracts`, `apps/server`, `packages/client-runtime`, `apps/web`, `apps/mobile`.

### `PSTER-06` — Universal Auto-Compact & Startup Status

- **Objetivo:** Tornar configurável o threshold de auto-compactação para **todos os agentes suportados** (por host, local e remoto) e padronizar o estado visual `Starting <Agent>…` durante spawn e handshake.
- **O que o T3 Code já tem:** `autoCompactThreshold` já existe em [contextWindow.ts](packages/client-runtime/src/state/contextWindow.ts), `autoCompactWindow` no Claude, `autoCompactionEnabled` no Pi, e `startupPhase` em [threadExecution.ts](packages/client-runtime/src/state/threadExecution.ts) (Cursor, Pi, Muse, Claude).
- **Delta no T3 Code:**
  - Expor threshold configurável em Settings (por ambiente/host) e propagar para todos os adapters suportados.
  - Garantir emissão consistente de `startupPhase` em todos os providers (incluindo ACP/Antigravity e Codex) antes de entrar em _Waiting_.
- **Superfícies:** `packages/contracts`, `packages/provider-*`, `apps/server/src/orchestration-v2/Adapters`, `packages/client-runtime`, `apps/web`, `apps/mobile`, `apps/mobile-nitro`.

### `PSTER-07` — Hour Tracking / WakaTime

- **Objetivo:** Registrar automaticamente tempo ativo de desenvolvimento (usuário e agentes) no WakaTime, com resiliência offline e visualização rápida na barra de status.
- **Delta no T3 Code:**
  - Serviço de heartbeats com fila durável offline e health check.
  - Modo Relay (seleção de projetos, intervalos dinâmicos, rotação e pesos) para ambientes multi-root/remotos + OAuth pessoal para exibir horas do dia na UI.
- **Superfícies:** `packages/contracts`, `apps/server`, `packages/client-runtime`, `apps/web`.

---

## P2 / P3 — Arquitetura Avançada & Épicos Grandes (Requerem Design no T3 Code)

### `PSTER-08` — Post-Quantum Hybrid Cryptography & Sealed Audit Log

- **Objetivo:** Endurecer o armazenamento criptográfico do Vault (`PSTER-02`) e os logs de auditoria contra captura futura ("harvest now, decrypt later") e adulteração silenciosa.
- **O que precisa ser desenhado especificamente para o T3 Code (Node/TypeScript):**
  - Avaliar primitivas PQC disponíveis e confiáveis no ecossistema Node/TS (ex: ML-KEM-768 + X25519 e ML-DSA-65 + Ed25519 com envelope versionado e fallback compatível).
  - Definir o formato de **Sealed Audit Log** append-only encadeado por HMAC + âncora assinada para eventos críticos do Vault e da Policy Gate.
- **Superfícies:** `apps/server/src/{auth,secrets}`, `packages/contracts`.

### `PSTER-09` — Native UI Studio & Database Diagrams

- **Objetivo:** Trazer um workbench visual de alta fidelidade para exploração/revisão de UI e diagramas/diff de banco de dados diretamente dentro do T3 Code.
- **O que precisa ser desenhado especificamente para o T3 Code:**
  - Aproveitar a infraestrutura existente de `apps/server/src/preview`, `apps/server/src/htmlRender` e MCP toolkits em vez de duplicar um motor paralelo.
  - **UI Studio:** preview fiel ao código fonte, exploração de variantes lado a lado, lint anti-slop, _Break-UI_ com fixtures adversariais e diff/verify.
  - **Database Diagrams:** introspecção offline (SQL DDL, TypeORM, Prisma, Drizzle) inclusive contra refs Git, análise determinística de risco de migração e canvas interativo de ERD / Before vs After.
- **Superfícies:** `packages/contracts`, `apps/server/src/{preview,htmlRender,mcp,cli}`, `apps/web`, `apps/desktop`.

### `PSTER-10` — Collaborative Spatial Review (Canal do `PSTER-09`)

- **Objetivo:** Permitir revisão colaborativa de time com pins/anotações espaciais e veredictos sobre previews do UI Studio e diagramas de DB.
- **Decisão aberta antes de implementar:** avaliar **se** e **como** construir isso aproveitando a infraestrutura que o T3 Code já tem (`apps/server/src/cloud`, T3 Connect, relay e guest shares) em vez de manter um servidor hub paralelo do zero.

---

## Itens do Backlog Original Removidos

- **~~Recently Deleted Workspaces (antigo `PSTER-09`)~~:** não faz sentido no modelo de threads/worktrees/settle/restore do T3 Code.
- **~~ACP Quiet Turn Reliability (antigo `PSTER-11`)~~:** era bug específico do runtime ACP do Orca; no T3 Code `packages/provider-acp` é outra arquitetura (bugs pontuais entram como fixes normais).
- **~~Linear Tasks Board & Fixes do Orca (antigo `PSTER-12`)~~:** o T3 Code já possui integração Linear nativa completa em `packages/issue-tracker-linear` e `apps/web/src/components/issue` sem os bugs do Orca.
