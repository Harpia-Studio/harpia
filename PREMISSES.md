# PREMISSES.md - Auditoria Completa de Premissas Quebradas e Problemas Estruturais (Harpia Studio MVP)

> **Escopo:** Auditoria forense completa do repositório **Harpia Studio** (`packages/studio-ui`, `apps/desktop`, `apps/web`, `packages/protocol`, `crates/harpia-core`, `crates/harpia-pty`, `crates/harpia-vault`, `crates/harpia-hub`, `crates/harpia-server`, `crates/harpia-cli`, `.github/workflows/release.yml`) comparada com as premissas originais do fork **Orca** (`~/repos/orca`) e com os padrões arquiteturais e de segurança definidos em `AGENTS.md`.
>
> **Metodologia:** 3 rodadas independentes de revisão (5 frentes paralelas na Rodada 1, 3 auditores adversariais/blind-spot na Rodada 2 e verificação direta em código na Rodada 3). Cada item abaixo possui evidência verificada em `arquivo:linha`.
>
> **Status deste documento:** Diagnóstico fechado para aprovação antes da execução das correções.

---

## 1. Resumo Executivo

Na primeira etapa desta sessão, corrigimos as **2 premissas originais** que causavam os crashes de boot e de dropdown na Status Bar:

1. **Resolvido:** Proxies lazy de `window.api` sem trap `has()` (`lazy-preload-namespace.ts`, `web-fallback-api.ts`, `web-preload-api.ts`, `install-harpia-api.ts`) + manifesto explícito de chaves + teste de paridade dos 17 slices lazy do Zustand.
2. **Resolvido:** Remoção dos 40 catch-alls `method.startsWith(...)` e 148+ casts `as never` em `harpia-runtime-client.ts` e `harpia-runtime-rpc-extended.ts` + correção de `accounts.*`, `plugins.list`, circular chunks do Vite, CSP de fonts/workers e suíte E2E interativa de fumaça (`pnpm test:e2e:interactive`).

Entretanto, a auditoria ponta a ponta em 3 rodadas revelou que o problema raiz vai muito além da camada de proxies: **a UI herdada do Orca foi construída sobre premissas de Electron + servidor Node + SQLite local/IPC síncrono que foram silenciosamente quebradas ou emuladas apenas parcialmente na migração para Rust + Tauri v2 + `harpia serve`**, além de brechas críticas de segurança, perda silenciosa de dados e falhas de build/empacotamento nas features nativas do Harpia.

### Contagem Consolidada por Domínio e Severidade

| Domínio | P0 (Bloqueador MVP / Segurança / Perda de Dados) | P1 (Funcionalidade Quebrada / Confiabilidade) | P2 (Polimento / Tech Debt / Performance) | Total |
| :--- | :---: | :---: | :---: | :---: |
| **1. Segurança, Privacidade e Fronteiras (`P-SEC`)** | 6 | 4 | 0 | 10 |
| **2. PTY, Terminal e Agent Sessions (`P-PTY`)** | 3 | 1 | 0 | 4 |
| **3. Fluxos Core da IDE (`P-IDE`)** | 9 | 4 | 2 | 15 |
| **4. Contratos Bridge <-> Rust e Features Harpia (`P-RPC`)** | 6 | 3 | 0 | 9 |
| **5. Identidade Desktop vs Web e Tauri OS (`P-DESK`)** | 3 | 3 | 0 | 6 |
| **6. Persistência Split-Brain, Hydration e Push (`P-SYNC`)** | 2 | 3 | 0 | 5 |
| **7. Build, Packaging e Release Pipeline (`P-REL`)** | 2 | 3 | 0 | 5 |
| **8. Deriva do Fork Orca e Branding (`P-FORK`)** | 0 | 2 | 1 | 3 |
| **TOTAL** | **31** | **23** | **3** | **57** |

---

## 2. Mapa das 10 Grandes Premissas Quebradas (Orca vs Harpia)

Antes do catálogo detalhado, estas são as **10 premissas raiz** que explicam praticamente todos os 57 achados:

| # | Premissa original do Orca (Electron + Node) | Realidade atual no Harpia (Tauri v2 + Rust) | Efeito cascata |
| :---: | :--- | :--- | :--- |
| **A** | Desktop e Web são ambientes distintos; só o cliente Web seta `window.__ORCA_WEB_CLIENT__ = true`. | `install-harpia-api.ts` seta `__ORCA_WEB_CLIENT__ = true` **incondicionalmente** (inclusive no Tauri Desktop), e **depois** de módulos já terem lido `false` no import. | Desliga ~200+ features no Desktop, quebra barra de título/traffic lights no macOS e coloca botões de janela mortos no Web. |
| **B** | A UI roda sob Electron com `dialog`, `shell`, `clipboard`, `Notification`, drag-and-drop nativo e `webUtils.getPathForFile`. | Tauri v2 está sem plugins (`dialog`, `opener`, `notification`, `clipboard-manager`), sem `on_new_window`, sem handler de `WindowEvent::DragDrop` e reutiliza `createWebPreloadApi()`. | Pickers de pasta/arquivo retornam `null`, abrir no editor/Finder/URL falha, OS drag-and-drop é engolido, notificações retornam `not-supported`. |
| **C** | Seletores de worktree (`"id:<projectId>::<path>"`) são entendidos nativamente por todos os handlers RPC. | `ctx.resolveWorktreeId` em `harpia-runtime-client.ts` ignora strings `"id:..."` e `resolve_studio_root` no Rust não traduz IDs compostos. | Quebra ~20+ RPCs estendidas de Git, Search e Arquivos de uma só vez, além de fazer UI Studio/DB Diagram escanear `cwd()` errado. |
| **D** | O transporte PTY entrega streaming binário multiplexado com handshake `{ type: 'ready' }`, `sendBinary`, resize, replay de scrollback e evento de saída com `exitCode`. | `terminal.multiplex` dá deadlock, `terminal.subscribe` passa objeto `BinaryFrame` para `TextDecoder.decode` (crash 1002), `terminal.send` retorna shape errado, `exitCode` é descartado e `kill` deixa processos filhos órfãos. | Terminais interativos travam, quebram WebSocket ou perdem saída/exit code. |
| **E** | Conversas de agentes e configurações persistem em banco único no host e sincronizam em tempo real via eventos push. | `chat.runTurn` não grava em `agent_journal`, sessões vivem só em RAM, Settings/UI/Profiles/Rules/Keybindings vivem em `localStorage` dessincronizado do SQLite e 15 tópicos push do Rust não têm nenhum assinante na UI. | Reload apaga histórico de chat; configs não refletem no backend Rust; arquivos/git/settings não atualizam em tempo real. |
| **F** | `pnpm typecheck` valida todos os contratos entre UI e backend. | `@harpia/studio-ui` não tem `tsconfig.json` nem `typecheck` (e `public.d.ts` mente sobre o construtor); `src/bridge/` tem 12 erros reais de TypeScript e dezenas de `.catch(() => ({ ok: true }))` mascaram erros de Serde do Rust. | Mismatches de schema (`envSecretRefs: []`, `onto` vs `ontoRef`, `commitOid` vs `commitSha`, `hits` vs `Array`) passam limpos no CI e quebram silenciosamente em runtime. |
| **G** | Operações de arquivo suportam leitura binária/chunked, upload em estágios (>720 KB) e CAS (`diskPrecondition`). | `file.read` retorna `content: ""` para binários (fazendo o editor abrir PNG/PDF como texto vazio), uploads >720 KB são no-op e `diskPrecondition` é ignorado mesmo com capability anunciada. | Abrir binário pode sobrescrevê-lo com 0 bytes; salvar arquivo >720 KB perde tudo; edições simultâneas de agentes são sobrescritas. |
| **H** | Fronteiras de segurança (Secret Shield, Policy Gate, PQ Auto-Resume, Aprovações, Hub) são fail-closed em todos os caminhos RPC e CLI. | `studio.draft.create`, `studio.ui.*`, `studio.db.*`, `file.*` e `terminal.create` contornam `fs_guard`/`PolicyGate`/sanitização de env; PQ Auto-Resume aceita chave pública não pinada e `resumePrompt` não assinado; modal de aprovação tem clickjacking e auto-preenche challenge 2FA; `/collab/review` tem XSS. | Agentes ou atacantes podem ler `.env`/`~/.ssh`, sobrescrever hooks, executar comandos arbitrários fora do gate ou injetar prompts via Hub. |
| **I** | O binário Desktop, a CLI `harpia` e o pipeline de release são consistentes entre canais e OSes. | `tauri.prod.conf.json` nomeia o GUI como `harpia` (colidindo com `harpia-cli` e fazendo hooks do Claude abrirem janelas GUI); `release.yml` duplica `apps/desktop/` no `--config` e compila o frontend antes de resolver `CHANNEL`. | Todos os 4 targets de release falham no GitHub Actions e hooks do Policy Gate quebram em produção Desktop. |
| **J** | Superfícies exclusivas do ecossistema fechado Orca (Orca Cloud, Mobile App, Relay, VM, WakaTime, Paired Servers) foram removidas ou migradas. | Várias telas, botões, links para `orca.dev` / App Store do Orca, `github.com/stablyai/orca` e defaults pessoais (`Joao`/`Kermit`) continuam expostos na UI ou no bundle de 101 MB. | Fluxos quebrados para o usuário final, vazamento de branding do Orca e bundle excessivamente pesado. |

---

## 3. Catálogo Completo de Premissas Erradas e Problemas Estruturais

### Domínio 1: Segurança, Privacidade e Fronteiras de Proteção

#### `P-SEC-01` [P0] Leitura e escrita arbitrária de arquivos fora do workspace e do Secret Shield via `studio.*` e `file.*`
- **Premissa quebrada:** Todo acesso a disco por agentes ou RPCs `WorkspaceScoped` passa pelo `fs_guard` (confinamento no workspace), Secret Shield (`.env`, `*.pem`, `~/.ssh`) e `PolicyGate` (proteção de `.claude/hooks/*`, `.harpia/policy.json`).
- **Evidência:**
  - `crates/harpia-core/src/lib.rs:7046-7064` (`studio.draft.create`, Tier 1 `WorkspaceScoped`): lê qualquer `sourcePath` no disco sem `fs_guard` nem `evaluate_file_guard`.
  - `crates/harpia-core/src/ui_studio.rs:1530,1863` (`studio.ui.buildShow`, `studio.ui.buildExplore`) e `crates/harpia-core/src/db_diagram.rs:2388` (`studio.db.renderDiagram`): escrevem em qualquer `outPath` sem `fs_guard` nem `PolicyGate`.
  - `crates/harpia-core/src/lib.rs:1900-1933` (`file.read`, `file.write`, `file.copy`, `file.rename`, `file.delete`): não invocam `evaluate_file_guard` nem `PolicyGate` quando `!caller.is_human()`.
- **Impacto:** Um agente com acesso à RPC pode exfiltrar `~/.ssh/id_rsa` ou `.env` e sobrescrever seus próprios hooks/políticas de guarda.
- **Correção:** Enforçar `fs_guard::resolve_within_root` + `evaluate_file_guard` + `PolicyGate` em todas as operações de leitura/escrita de arquivos e restringir `sourcePath`/`outPath` em `studio.*` ao workspace ativo ou diretório gerenciado de artefatos.

#### `P-SEC-02` [P0] `terminal.create` (Tier 1) permite escape de workspace e vaza variáveis secretas de ambiente
- **Premissa quebrada:** Sessões de terminal criadas por agentes respeitam confinamento de diretório (`cwd`) e sanitização de ambiente (`AgentAndVault`), sem expor `AWS_*`, `OPENAI_*`, `GH_TOKEN` ou `DATABASE_URL`.
- **Evidência:** `crates/harpia-core/src/lib.rs:1627-1698`: permite que chamadores não humanos passem `shell`, `args` e `cwd` arbitrários e inicializa o PTY com perfil `InteractivePty` (que preserva segredos do host).
- **Impacto:** Agentes contornam completamente o Secret Shield e o Policy Gate simplesmente abrindo um PTY arbitrário.
- **Correção:** Para `!caller.is_human()`, confinar `cwd` dentro do workspace autorizado, aplicar sanitização de ambiente `AgentAndVault` e exigir avaliação do `PolicyGate` para `shell`/`args` customizados.

#### `P-SEC-03` [P0] Auto-Resume Pós-Quântico confia em chave pública não pinada e deixa `resumePrompt` sem assinatura
- **Premissa quebrada:** Qualquer evento remoto capaz de acordar ou enviar prompt a um agente local exige assinatura híbrida PQ verificada contra identidade pinada de um membro conhecido e cobre integralmente o prompt executado (`AGENTS.md`: "Authenticate AI Auto-Resume").
- **Evidência:**
  - `crates/harpia-core/src/hub_manager.rs:805-834` (`verify_decision_event`): lê a chave pública `pk` diretamente do evento não confiável recebido do servidor sem verificar contra o registro pinado de colegas/membros.
  - `crates/harpia-core/src/hub_manager.rs` (`canonical_decision_payload`): omite `resume_prompt` e `annotations` do payload assinado.
  - `packages/studio-ui/src/renderer/src/components/collab/TeamCollabBridge.tsx:235-258`: passa `event.resumePrompt` vindo do servidor direto para `sendTurn`.
- **Impacto:** Um servidor Hub comprometido ou MITM pode forjar chaves/assinaturas ou adulterar `resumePrompt` para executar prompt injection remota em agentes locais.
- **Correção:** Verificar `pk` contra chaves públicas pinadas da sala/membro (fail-closed se desconhecida), incluir `resume_prompt` e `annotations` no transcript canônico assinado (ou gerar o prompt localmente a partir apenas de campos assinados) e rejeitar eventos não verificados.

#### `P-SEC-04` [P0] `StudioApprovalOverlay` vulnerável a clickjacking, bypass de 2FA forte e broadcast de `challenge_code`
- **Premissa quebrada:** Aprovações de ações críticas (Policy Gate / Managed Sudo / Vault) só podem ser autorizadas por gesto humano intencional, sem sobreposição de fila e com desafio 2FA digitado/confirmado apenas pelo humano.
- **Evidência:**
  - `packages/studio-ui/src/renderer/src/components/security/StudioApprovalOverlay.tsx:45`: insere novos pedidos no início (`queue[0]`), trocando o alvo sob o cursor no meio do clique.
  - `StudioApprovalOverlay.tsx:88-89`: preenche automaticamente `confirmationCode: request.challengeCode` sem entrada do usuário.
  - `crates/harpia-core/src/lib.rs:1425-1428,4677-4680`: transmite `challenge_code` em texto claro no barramento global de eventos.
  - `AgentPolicyApprovalDialog.tsx:179-216` e `ManagedSudoApprovalDialog.tsx:95-138`: não verificam `event.isTrusted` e prendem o usuário em modal sem fechamento se o pedido expirar ou der erro de RPC.
- **Impacto:** Um agente pode disparar uma solicitação privilegiada no instante em que o usuário clica em aprovar outra ação, ou ler o `challenge_code` no barramento de eventos; além disso, pedidos expirados travam a tela.
- **Correção:** Trocar para fila FIFO (append), adicionar cooldown curto de foco ao trocar de pedido, exigir digitação manual do `challengeCode` para ações Strong-2FA, nunca emitir `challenge_code` no event bus público, validar `event.isTrusted` e sempre permitir dispensar pedidos expirados/com erro.

#### `P-SEC-05` [P0] XSS armazenado/refletido em `/collab/review/{token}` e conflito de CSP no `harpia-server`
- **Premissa quebrada:** Páginas públicas/compartilhadas de revisão nunca interpolam texto controlado por usuário em `innerHTML` e têm CSP compatível e restritiva.
- **Evidência:**
  - `crates/harpia-hub/src/server.rs:2033,2085`: interpola `customAnswer` dentro de `mount.innerHTML` sob CSP com `'unsafe-inline'`.
  - `crates/harpia-server/src/lib.rs:288-314`: `host_guard_middleware` sobrescreve o CSP próprio de `collab_review.rs` com `script-src 'self'`, quebrando o script inline de `/collab/review/{token}` local; `review_answer_handler` não chama `check_origin_header`.
- **Impacto:** Risco direto de XSS no Hub público e página `/collab/review/{token}` quebrada no servidor local.
- **Correção:** Substituir `innerHTML` por DOM APIs seguras (`textContent`/criação de nós) ou sanitização estrita com escape completo de atributos/HTML, mover scripts de review para arquivo externo servido sob `script-src 'self'` (ou nonce por request preservado pelo middleware) e validar `Origin` em `review_answer_handler`.

#### `P-SEC-06` [P0] Vault / API Keys / CLI Vault e Secret Bindings silenciosamente falham ou apagam `.env` sem salvar no Vault
- **Premissa quebrada:** Criar/editar/deletar/revelar segredos e alternar variáveis `.env` para "Shielded" persistem com segurança no `harpia-vault` criptografado.
- **Evidência:**
  - `packages/studio-ui/src/bridge/install-harpia-api.ts:305-404`: conecta apenas `list` para `cliVault`/`apiKeys`; `add`, `update`, `delete`, `reveal`, `copy`, `importFromHost` e `globalSecrets` caem em no-ops do `withFallback` e mapeiam campos errados (`cli`/`accessMode`/`attach`/`headerName`/`envAllowed`/`createdAtMs` vs Rust `CliProfileMeta`/`ApiKeyMeta`).
  - `packages/studio-ui/src/bridge/harpia-runtime-rpc-extended.ts:564-579`: `project.setSecretBinding` envia `literalValue` em vez de `value` e omite `scope`; `project.deleteSecretBinding` envia `{ projectId, name }` em vez de `{ id }`, e ambos engolem erros com `.catch(() => ({ ok: true }))`.
  - `packages/studio-ui/src/bridge/harpia-runtime-rpc-extended.ts:1032-1037`: `cliVault.getShieldStatus` falha ABERTO (`enabled: true`) em caso de erro.
- **Impacto:** Ao blindar uma variável de `.env`, o valor é removido do `.env` mas **nunca salvo no Vault** (perda silenciosa de segredo), e a UI de Vault/API Keys parece funcionar enquanto descarta mutações.
- **Correção:** Conectar todas as operações CRUD de `cliVault`, `apiKeys` e `globalSecrets` às RPCs reais do `harpia-vault` com tipos gerados de `@harpia/protocol`, propagar erros (nunca `.catch(() => ({ ok: true }))`) e falhar fechado (`enabled: false`) em `getShieldStatus`.

#### `P-SEC-07` [P1] Downgrade silencioso de canal Pós-Quântico no Hub + escalação `Admin -> Owner` + segredos PQ/invites em texto claro
- **Premissa quebrada:** Falha na conexão PQ ou mismatch de fingerprint falha fechado; apenas `Owner` gere privilégios de `Owner`; chaves privadas e tokens de convite nunca ficam em texto claro no disco (`AGENTS.md`).
- **Evidência:**
  - `packages/studio-ui/src/renderer/src/store/harpia-hub-store.ts:320-354` e `team-collab-store.ts:62-73`: fazem fallback silencioso para HTTP/WS clássico quando `hub.pq.connect` falha (inclusive em mismatch de fingerprint).
  - `crates/harpia-hub/src/auth.rs:1001,1068-1135`: usuário com papel `Admin` pode se promover a `Owner` ou resetar a senha do `Owner`.
  - `crates/harpia-hub/src/pqc.rs:303-322` e `auth.rs:1208-1220`: seeds privados PQ são gravados em JSON texto claro com janela `0o644`; invite tokens ficam armazenados e listados em texto claro.
- **Impacto:** Viabiliza downgrade MITM, tomada de controle do Hub por `Admin` e exposição de chaves privadas/convites em disco.
- **Correção:** Fail-closed em erro de PQ/fingerprint, bloquear promoção/reset de `Owner` por `Admin`, selar seeds PQ via `harpia-vault` (com escrita atômica `0o600`) e armazenar apenas hash dos invite tokens (exibindo o plaintext uma única vez na criação).

#### `P-SEC-08` [P1] Vetores de DoS e spoofing no `harpia-hub` e `hub_manager`
- **Premissa quebrada:** Endpoints públicos do Hub têm limites de memória/concorrência e validam autoria/permissão por tópico.
- **Evidência:**
  - `crates/harpia-hub/src/server.rs:562-564`: mapa `pq_channels` não autenticado e sem limite de entradas.
  - `crates/harpia-hub/src/auth.rs:712-777`: executa `Argon2id` dentro de lock `Immediate` do SQLite e mantém `login_failures` sem limite/TTL.
  - `crates/harpia-core/src/hub_manager.rs:712-789`: `GzDecoder` sem teto de bytes descompactados (gzip bomb).
  - `crates/harpia-hub/src/server.rs:1129-1133,1328-1384`: permite spoofing de `sender` e não verifica autorização de acesso ao tópico.
- **Impacto:** Travamento do Hub por exaustão de RAM/SQLite lock ou injeção de mensagens em salas/tópicos alheios.
- **Correção:** Limitar e expirar `pq_channels`/`login_failures`, mover `Argon2id` para fora da transação SQLite (`spawn_blocking`), aplicar `take(MAX_DECOMPRESSED_BYTES)` no `GzDecoder` e derivar `sender`/ACL do token autenticado.

#### `P-SEC-09` [P1] Bypass do Policy Gate (comandos compostos), fallback fail-open na CLI e falhas no Managed Sudo
- **Premissa quebrada:** Comandos compostos (`&&`, `;`, `|`) avaliam cada segmento independentemente; CLI sem daemon nunca assume `CallerContext::human_ui()`; Managed Sudo não trava em timeout nem aceita bypass de denylist.
- **Evidência:**
  - `crates/harpia-core/src/policy_gate.rs:1820-1843,3354-3433`: `ShellVerb`/`ShellRegex` permite comando composto inteiro se o primeiro segmento casar com regra Allow/Grant.
  - `crates/harpia-cli/src/commands.rs:685-709`: quando `control.json` está inacessível, o fallback local usa `CallerContext::human_ui()`.
  - `crates/harpia-vault/src/managed_sudo.rs:198-228,1228-1531`: timeout em processo setuid `sudo` pode dar deadlock em `EPERM` + `child.wait()`, leitura de stdout/stderr sem teto de memória, e bypass de denylist via `systemctl --no-pager edit`, `/etc//sudoers` e `--exec=...`.
- **Impacto:** Um agente pode encadear `git status && rm -rf ...`, rodar a CLI como humano quando o daemon não responde, ou contornar a denylist do Managed Sudo.
- **Correção:** Avaliar todos os subcomandos da AST/parser de shell (negando se qualquer segmento for negado/exigir aprovação), falhar fechado no fallback da CLI para chamadores de agente, normalizar caminhos canônicos e flags antes da denylist do Managed Sudo e limitar leitura de saída + encerramento sem deadlock.

#### `P-SEC-10` [P1] `harpia-server` rejeita origem Tauri, omite `'wasm-unsafe-eval'` e `apps/web` não autentica `HARPIA_AUTH_TOKEN`
- **Premissa quebrada:** O servidor web local funciona com autenticação por token, suporta módulos WASM quando necessários e aceita conexões legítimas do Desktop Tauri.
- **Evidência:**
  - `crates/harpia-server/src/lib.rs`: `is_allowed_origin` rejeita `tauri://localhost` (e `http://tauri.localhost` no Windows); CSP do SPA omite `'wasm-unsafe-eval'`.
  - `apps/web`: `WebConnect.tsx` é código morto não montado; não há fluxo de UI para informar/enviar `HARPIA_AUTH_TOKEN` ao conectar em modo remoto.
- **Impacto:** `harpia serve` protegido por token não pode ser usado pelo app web, e chamadas cruzadas Tauri -> servidor local são bloqueadas por origem.
- **Correção:** Permitir origens Tauri explicitamente quando aplicável, adicionar fluxo real de autenticação de token no `apps/web` (e validar necessidade real de `'wasm-unsafe-eval'` para dependências WASM do editor/shiki).

---

### Domínio 2: PTY, Terminal Streaming e Sessões de Agentes

#### `P-PTY-01` [P0] Streaming de Terminal/PTY está completamente quebrado ponta a ponta
- **Premissa quebrada:** O frontend (`RemoteRuntimeTerminalMultiplexerBase` / `remote-runtime-pty-transport`) consegue abrir PTYs, negociar multiplexação binária, enviar teclas, redimensionar, ler scrollback e receber `exitCode`.
- **Evidência:**
  - `packages/studio-ui/src/bridge/harpia-runtime-client.ts:809`: `terminal.create` não retorna `.handle` esperado por `remote-runtime-pty-transport.ts:4036`.
  - `HarpiaRuntimeClient.subscribe()`: sem handler para `terminal.multiplex` (cai em `TERMINAL_EXTENDED_CONTRACTS['terminal.multiplex']` `{ ok: true }`, nunca emite `{ type: 'ready' }` nem implementa `subscription.sendBinary(...)` -> deadlock infinito).
  - `harpia-runtime-client.ts:2306-2309`: `terminal.subscribe` passa o objeto `BinaryFrame` para `TextDecoder.decode(bytes)` -> lança `TypeError`, levando `WebSocketTransport` (`transport.ts:427-462`) a fechar o WebSocket com código `1002` e o Tauri a descartar todos os frames.
  - `harpia-runtime-client.ts:812-820`: `terminal.send` retorna `{ ok: true }` em vez de `{ send: { accepted: true } }`.
  - `TERMINAL_EXTENDED_CONTRACTS['terminal.wait']` faz shadow da RPC real `terminal.wait` no Rust (`crates/harpia-core/src/lib.rs:1758`); `terminal.updateViewport` não chama `terminal.resize`; scrollback (`terminal.read`) nunca é reproduzido; pumps binários do Tauri/Axum emitem apenas `BinaryFrame::close` e descartam `exitCode` (sem evento `terminal.exited`).
- **Impacto:** Nenhum terminal integrado funciona de forma confiável no Desktop ou no Web.
- **Correção:** Implementar o protocolo completo de `terminal.create` (retornando `handle`), `terminal.multiplex` (com `ready` + `sendBinary`), extrair `frame.payload` (`Uint8Array`) antes do `TextDecoder`, corrigir retorno de `terminal.send`, remover shadow de `terminal.wait`, conectar `terminal.updateViewport -> terminal.resize`, reproduzir scrollback inicial e emitir `terminal.exited` com `exitCode`.

#### `P-PTY-02` [P0] Chat de Agentes perde todo o histórico no reload (vazio de persistência + streaming fragmentado)
- **Premissa quebrada:** Prompts do usuário e respostas dos agentes são persistidos no SQLite (`agent_journal`), reidratados ao recarregar a janela e transmitidos como deltas em uma mesma bolha/turno.
- **Evidência:**
  - `crates/harpia-core/src/lib.rs:4134-4315`: `chat.runTurn` nunca grava o prompt do usuário nem a resposta do assistente em `agent_journal`.
  - `packages/studio-ui/src/bridge/harpia-agent-sessions.ts:84,1154-1185,1414-1440`: armazena mensagens apenas em RAM, nunca carrega histórico de `chat.list`/`chat.messages`, e `agentSession.ensure` sobrescreve sessões existentes.
  - `packages/studio-ui/src/bridge/harpia-runtime-client.ts:2244-2300`: `nativeChat.subscribe` emite eventos `lifecycle` inválidos (sem `turnId` e com estados fora do contrato) e quebra cada delta de token em uma nova bolha de mensagem; `agentSession.setOption` é no-op e `close()` não descarta `agentSessions`.
- **Impacto:** Toda conversa com agentes some ao reiniciar o app ou recarregar o navegador, e o streaming nativo quebra a renderização das mensagens.
- **Correção:** Persistir turnos e mensagens em `agent_journal` dentro de `chat.runTurn`, hidratar `HarpiaAgentSessionManager` a partir de `chat.list`/`chat.messages`, tornar `agentSession.ensure` idempotente, alinhar o protocolo de streaming/lifecycle de `nativeChat.subscribe` com `turnId` e agregar deltas no mesmo turno.

#### `P-PTY-03` [P0] `agent.catalog` vs `agent.installed` confundidos na ponte e na UI
- **Premissa quebrada:** A detecção de agentes instalados reflete quais CLIs (`claude`, `codex`, `gemini`, etc.) realmente existem no sistema.
- **Evidência:** `harpia-agent-sessions.ts:1065-1079`, `SettingsQuickControls.tsx:176-195` e `harpia-runtime-client.ts:2359,2467` misturam `agent.catalog` (catálogo estático de 10 agentes) com `agent.installed` (agentes detectados).
- **Impacto:** Dependendo da tela, o app afirma que 0 agentes estão instalados ou que todos os 10 estão instalados.
- **Correção:** Separar explicitamente `agent.catalog` (metadados) de `agent.installed` (status de detecção real por binary/auth) e padronizar o mapeamento em um único helper tipado.

#### `P-PTY-04` [P1] Vazamento de processos filhos/zumbis e shell integration quebrada no `harpia-pty`
- **Premissa quebrada:** Fechar uma aba de terminal encerra toda a árvore de processos (ex.: dev servers, watchers) sem deixar zumbis, e shell integration (OSC 133/cwd) funciona em `bash`, `zsh` e PowerShell.
- **Evidência:**
  - `crates/harpia-pty/src/session.rs:106-110,760-764`: mata apenas o PID direto do shell (não o process group / Job Object), deixando filhos órfãos rodando em background.
  - `crates/harpia-pty/src/session.rs:430`: rollback em erro de spawn pula `child.wait()` (vazamento de processo zumbi).
  - `crates/harpia-pty/src/session.rs:297-319,908-914`: shell integration quebrada para `zsh`, `bash` interativo e `powershell.exe` no Windows; `session.rs:648-663` tem race no lock de `resize`.
- **Impacto:** Portas continuam ocupadas após fechar o terminal/workspace, processos zumbis se acumulam e detecção de CWD/status de comando falha.
- **Correção:** Encerrar o process group (`killpg` em Unix / Job Object com `KILL_ON_JOB_CLOSE` em Windows), sempre dar `wait()` no caminho de rollback, corrigir scripts de init de `zsh`/`bash`/`powershell` e proteger `resize` com lock consistente.

---

### Domínio 3: Fluxos Core da IDE (Editor, Diff, Git, Search, Automations, AI Memory, Tasks, Command Palette)

#### `P-IDE-01` [P0] Causa Raiz Transversal: `ctx.resolveWorktreeId` ignora `"id:..."` e não traduz IDs compostos para UUID do Rust
- **Premissa quebrada:** Toda RPC que recebe `worktree: toRuntimeWorktreeSelector(id)` (`"id:<projectId>::<worktreePath>"`) resolve corretamente para o `workspaceId` UUID do `harpia-core`.
- **Evidência:** `packages/studio-ui/src/bridge/harpia-runtime-client.ts:2054-2083` vs `packages/studio-ui/src/renderer/src/runtime/rpc/targets/runtime-worktree-selector.ts:7-13`. O método `this.resolveWorkspaceId` (linha 407) já sabe resolver ambos, mas não foi conectado em `ctx.resolveWorktreeId`. Além disso, `crates/harpia-core/src/lib.rs:6330-6339` (`resolve_studio_root`) também não entende IDs compostos e faz fallback silencioso para `std::env::current_dir()`.
- **Impacto:** Quebra **~20+ RPCs** de uma vez (`files.search`, `files.searchPaths`, `files.listMarkdownDocuments`, `files.pathsExist`, `files.createDirNoClobber`, `git.history`, `git.refs`, `git.localBranches`, `git.createBranch`, `git.blame`, `git.fetch`, `git.pull`, `git.push`, `git.commitDiff`, `git.branchCompare`, `git.branchDiff`, `git.commitCompare`, `git.submoduleStatus`, `git.bulkDiscard`, `git.rebase*`, `git.localBaseBranchSyncStatus`, `worktree.set`, `worktree.forceDeleteBranch`) e faz UI Studio / DB Diagram escanear a pasta errada.
- **Correção:** Unificar a resolução em `this.resolveWorkspaceId(...)` (com refresh lazy do índice quando não encontrado) em toda a bridge e suportar/validar resolução canônica em `resolve_studio_root` no Rust (falhando com erro claro em vez de cair em `current_dir()`).

#### `P-IDE-02` [P0] Abrir arquivos binários (PNG, JPG, PDF) abre texto vazio editável e quebra previews de mídia
- **Premissa quebrada:** Arquivos binários sinalizam `binary_file` em `files.read` e têm bytes brutos servidos por `files.readChunk` / `files.readPreview`.
- **Evidência:** `runtime-remote-file-content.ts:32-67`, `web-media-preview-grant.ts:68-82`, `harpia-runtime-client.ts:864-907`, `crates/harpia-core/src/files.rs:191-216`. `file.read` retorna `isBinary: true, content: ""`; o cliente só ativa preview binário se `files.read` lançar erro `'binary_file'`. Sem isso, abre como arquivo de texto vazio (`isBinary: false`). `files.readChunk` chama `file.read` texto e falha o paged read para >2 MiB e previews de imagem/áudio/vídeo/PDF.
- **Impacto:** Clicar em uma imagem/PDF abre editor vazio e um Cmd+S ou auto-save **sobrescreve o arquivo binário com 0 bytes**.
- **Correção:** Adicionar `file.readChunk` (bytes brutos base64 com offset/length) e `file.readPreview` (base64 + `mimeType` + `isImage`) em `crates/harpia-core/src/files.rs`, retornar `err('binary_file', 'binary_file')` em `files.read` quando `isBinary === true` e conectar `readChunk`/`readPreview`.

#### `P-IDE-03` [P0] Salvar arquivos >720 KB perde todas as edições silenciosamente (staged upload no-op)
- **Premissa quebrada:** Uploads em estágios (`files.startUpload`, `files.appendUploadChunk`, `files.commitUpload`) montam os chunks e gravam no disco.
- **Evidência:** `runtime-file-mutation-client.ts:73-88`, `remote-runtime-memory-limits.ts:20`, `harpia-runtime-rpc-extended.ts:380-384`. Acima de 720 KiB, o editor usa upload em estágios e os 4 handlers retornam `ok({ ok: true, uploadId })` sem escrever nada.
- **Impacto:** O ponto de dirty desaparece no Monaco como se tivesse salvo, mas 0 bytes são gravados.
- **Correção:** Implementar buffer real de staged upload por `uploadId` (com limite de tamanho, TTL e `abortUpload`) e gravar via `file.write` (com verificação de `diskPrecondition`) no `commitUpload`.

#### `P-IDE-04` [P0] `files.writeIfUnchanged` anuncia `diskPrecondition` mas sobrescreve edições concorrentes sem checar
- **Premissa quebrada:** Quando o host anuncia `files.write.disk-precondition.v1`, ele valida o estado atual em disco antes de gravar (CAS).
- **Evidência:** `web-file-mutation-methods.ts:214-219`, `file-write-disk-precondition.ts:17-26`, `harpia-runtime-client.ts:56-58,926-939`. `harpia-runtime-client.ts` anuncia a capability mas ignora `p.diskPrecondition` (só checa `p.expectedSha256`).
- **Impacto:** Edições concorrentes feitas por agentes ou editores externos são silenciosamente sobrescritas sem alerta de conflito.
- **Correção:** Avaliar `compareDiskWritePrecondition` contra o conteúdo atual em disco e enviar `expectedSha256` atômico para `file.write` no Rust (ou remover a capability até implementar CAS completo no Rust).

#### `P-IDE-05` [P0] Git History, Branch Compare, Commit Compare e Historical/Branch Diff todos quebrados
- **Premissa quebrada:** `git.history` retorna `GitHistoryResult` (`{ items }`), `*Compare` retorna `{ summary, entries }` e `*Diff` retorna `GitDiffResult` (`{ kind: 'text', originalContent, modifiedContent, ... }`).
- **Evidência:**
  - `harpia-runtime-rpc-extended.ts:661-671` vs `git-history-types.ts:44-58,87-105`: retorna `{ commits }` em vez de `{ items }`.
  - `harpia-runtime-rpc-extended.ts:746-771` vs `crates/harpia-core/src/lib.rs:1957-1966,4052-4069` e `git-diff-compare-types.ts:27-78`: passa `{ staged: false }` (inválido para `GitDiffParams`), passa `commitOid` em vez de `commitSha`, e retorna `{ files: [], diff }` em vez de `{ summary, entries }` ou `GitDiffResult`.
- **Impacto:** Histórico de commits, comparação de branches e diffs históricos ficam vazios ou quebram o `DiffViewer`.
- **Correção:** Transformar `GitCommitLogEntry[]` em `GitHistoryResult`, implementar `git.branchCompare`/`git.commitCompare` com `{ summary, entries }` e implementar `git.branchDiff`/`git.commitDiff` via `git.readBlob` pareado retornando `GitDiffResult`.

#### `P-IDE-06` [P0] Ações de Git (`switchBranch`, `checkout`, `push`, `pull`, `fetch`, `rebase*`, merge/cherry-pick/revert) são no-op ou engolem erros
- **Premissa quebrada:** Comandos Git executam a operação real no repositório e reportam falhas (auth, push rejeitado, conflito) para a UI.
- **Evidência:**
  - `harpia-runtime-rpc-extended.ts:850-865`: `git.switchBranch`, `git.checkout` (apesar de `git.branch.checkout` já existir em `lib.rs:3463-3481`), `git.abortMerge`, `git.completeMerge`, `git.resolveConflict`, `git.cherryPick`, `git.revert`, `git.fastForward`, `git.forkSync` retornam `ok({ ok: true })` sem executar nada.
  - `harpia-runtime-rpc-extended.ts:719-744,791-811`: `git.push`/`pull`/`fetch`/`rebase*` usam `.catch(() => ({ ok: true }))`; `git.push` descarta `publish`/`forceWithLease`/`pushTarget`; `git.rebaseFromBase` envia `onto` enquanto Rust exige `ontoRef` (`lib.rs:3972`); `git.rebaseAutoStash` (que deve ler `{ autoStash: boolean }`) está mapeado para `git.rebase { action: 'start' }`!
- **Impacto:** Trocar branch não faz nada, falhas de push/pull/rebase parecem sucesso e checar config de autostash tenta iniciar um rebase.
- **Correção:** Conectar `switchBranch`/`checkout` a `git.branch.checkout`, remover todos os `.catch(() => ({ ok: true }))`, corrigir parâmetros (`ontoRef`, `setUpstream`), separar `git.rebaseAutoStash` como leitura de config e retornar erro tipado explícito para operações ainda não implementadas.

#### `P-IDE-07` [P0] Busca Global (`Cmd+Shift+F`) e Quick Open (`Cmd+P`) sempre vazios ou crasham com `undefined.map`
- **Premissa quebrada:** `files.search` retorna `{ files: SearchFileResult[], totalMatches, truncated }`; `files.searchPaths` retorna `RuntimeFileListResult` com `quickOpenSearchVersion: 3`; `files.listAll` lista recursivamente apenas arquivos.
- **Evidência:**
  - `harpia-runtime-rpc-extended.ts:386-399`, `crates/harpia-core/src/search.rs:177-182`, `code-search-types.ts:17-21`: `workspace.search` retorna objeto `SearchResult`, mas a bridge faz `Array.isArray(res) ? res : []` (descarta 100% dos matches), omite `files` e ignora `caseSensitive`/`useRegex`.
  - `runtime-file-search-client.ts:152-166,234-279`, `harpia-runtime-client.ts:1372-1384`: `files.searchPaths` chama busca de conteúdo (`workspace.search`), omite `files` (causa `TypeError: result.files.map`) e omite `quickOpenSearchVersion`; `files.listAll` chama `file.listDir` não recursivo sem filtrar diretórios e há conflito de tipo de retorno entre `web-filesystem-api.ts:136` (`{ files }`) e `runtime-file-search-client.ts:152` (`string[]`).
- **Impacto:** `Cmd+P` e `Cmd+Shift+F` (dois fluxos mais usados em qualquer IDE) não funcionam.
- **Correção:** Adicionar RPC `file.listAll` recursivo (usando `ignore::WalkBuilder`, apenas arquivos) no Rust, implementar `files.searchPaths` com `RuntimeFileListResult` (`quickOpenSearchVersion: 3`), mapear `workspace.search` para `{ files, totalMatches, truncated }` encaminhando `caseSensitive`/`regex`, e alinhar `files.listAll`.

#### `P-IDE-08` [P0] Página de Automations completamente quebrada (list, create, update, delete, show, runNow)
- **Premissa quebrada:** O CRUD e execução manual de automações seguem os contratos `validateAutomationListResponse` e `automation-host-client`.
- **Evidência:** `automation-scoped-list-client.ts:118-129,231-247,304-326`, `automation-list-response.ts:127-139`, `harpia-runtime-client.ts:1661-1674`, `harpia-runtime-rpc-extended.ts:993-1008`, `crates/harpia-core/src/lib.rs:2715-2755`.
  - `automation.list` omite `items` (dispara `AutomationHostScopeUnsupportedError` no load) e campos `AutomationSpec` não batem com `Automation`.
  - `automation.create` cai no passthrough direto para o Rust (espera `scheduleKind`, recebe `{ rrule, ... }`).
  - `automation.update` e `automation.delete` são no-ops (`{ ok: true }`); `automation.show` não envelopa em `{ automation }`; `automation.runNow` chama `automation.tick` (ignora `id` e retorna `Vec`).
- **Impacto:** Impossível listar, criar, editar, deletar ou disparar automações.
- **Correção:** Implementar `automation.update`, `automation.delete` e `automation.runNow` (por ID) no `harpia-core`, traduzir bidirecionalmente `Automation <-> AutomationSpec` na bridge e retornar `{ automations, items }`.

#### `P-IDE-09` [P0] Página de AI Memory sempre vazia, salva corrompendo viewer, delete no-op e maintenance exibe toast de erro vazio
- **Premissa quebrada:** `aiMemory.*` lista/busca páginas reais no SQLite, salva retornando `AiMemoryPageDetail`, deleta no banco e retorna resultado com `{ ok: true, action, message, output }`.
- **Evidência:** `harpia-runtime-client.ts:1480-1595`, `harpia-runtime-rpc-extended.ts:962-971`, `crates/harpia-core/src/extensions.rs:702-860`, `AiMemoryPage.tsx:114`, `use-ai-memory-controller.ts:212-227,259-272`.
  - `memory.search` retorna `Vec` (array) e retorna `[]` se `query` estiver vazio; a bridge lê `res?.hits ?? []` (sempre `[]`).
  - `aiMemory.writePage` retorna `MemoryPageRecord` sem `.path`; `readPage` omite `rawMarkdown`/`kind`; `deletePage` é no-op; `runMaintenance` retorna `MemoryLintReport` sem `ok: true` (dispara `toast.error(undefined)`); bootstrap omite `status.providerName`, `config.projectLinks` e usa chaves inventadas de capabilities.
- **Impacto:** Toda a página AI Memory aparenta estar vazia ou quebrada mesmo com dados no banco.
- **Correção:** Adicionar `memory.list` e `memory.delete` no Rust, ler array diretamente em `memory.search` e alinhar todos os retornos estritamente a `ai-memory-types.ts`.

#### `P-IDE-10` [P1] `git.status` mostra branch desatualizado, `ahead/behind: 0`, perde `oldPath` em renames e colapsa pastas untracked
- **Premissa quebrada:** O painel Source Control reflete HEAD real, divergência com upstream, arquivos renomeados e cada arquivo untracked individualmente.
- **Evidência:** `harpia-runtime-client.ts:1135-1201`, `crates/harpia-core/src/git.rs:241-253,1084-1100`. `branch` vem de cache de 15s, `ahead`/`behind` são fixos em `0`, `parse_changed_files_porcelain_v2_z` descarta `_orig_path`, e `--untracked-files=normal` emite pastas (`src/newdir/`) que dão erro ao clicar.
- **Impacto:** Badge de push/pull nunca aparece, diff de rename falha e clicar em pasta untracked dá erro de leitura.
- **Correção:** Consultar `workspace.gitStatus` (ou `--porcelain=v2 --branch`), incluir `oldPath` em `GitChangedFile` e usar `--untracked-files=all`.

#### `P-IDE-11` [P1] Mismatches em RPCs secundárias de Git (`discard`, `bulkDiscard`, `refs`, `blame`, `conflictOperation`, `submoduleStatus`, `remoteFileUrl`, `createBranch`, `bulkUnstage`)
- **Premissa quebrada:** Cada RPC de inspeção/ação Git respeita o contrato de entrada e saída do `source-control` preload API.
- **Evidência:** `crates/harpia-core/src/git_workflows.rs:540-553`, `git.rs:438`, `lib.rs:3443,3951-3954`, `harpia-runtime-rpc-extended.ts:673-717,773-789,833-841`, `harpia-runtime-client.ts:1306-1312`:
  - `git.discard` falha em untracked files (`git checkout --`); `git.bulkDiscard` envia `paths` em vez de loop com `relativePath`.
  - `git.refs` retorna objeto em vez de `GitHistoryItemRef[]`; `git.conflictOperation` retorna objeto em vez de string; `git.remoteFileUrl`/`remoteCommitUrl` retorna `{ url }` em vez de `string | null` (abre `[object Object]`); `git.submoduleStatus` retorna `{ submodules }` em vez de `GitStatusResult`.
  - `git.blame` envia `{ filePath }` para Rust que exige `{ relativePath, line: u32 }`; `git.createBranch` ignora `startPoint`; `git.bulkUnstage` em unborn HEAD roda `git rm --cached -- .` sem `-r`.
- **Impacto:** Botões do Source Control (descartar untracked, abrir no GitHub, blame, criar branch a partir de ref, unstage inicial) falham ou exibem dados incorretos.
- **Correção:** Alinhar cada assinatura no Rust e na bridge com `git-inspection-api.ts` / `git-operation-api.ts` e cobrir com testes de contrato tipados.

#### `P-IDE-12` [P1] `files.createFile` trunca existentes, `files.copy` falha em pastas, `files.pathsExist` e `files.listMarkdownDocuments` errados
- **Premissa quebrada:** Criar arquivo falha com `EEXIST` se já existir; copiar funciona em pastas; `pathsExist` checa `exists === true`; lista de Markdown é recursiva no formato `MarkdownDocument`.
- **Evidência:** `harpia-runtime-client.ts:929-939`, `crates/harpia-core/src/files.rs:316-325,365-379`, `harpia-runtime-rpc-extended.ts:329-363`.
- **Impacto:** Criar arquivo com nome existente apaga conteúdo; duplicar diretório falha; `pathsExist` diz que arquivos inexistentes existem; docs `.md` em subpastas somem.
- **Correção:** Verificar `stat.exists` antes de criar (`EEXIST`), suportar cópia recursiva em `copy_workspace_file`, checar `stat?.exists === true` em `pathsExist` e usar `file.listAll` para `listMarkdownDocuments`.

#### `P-IDE-13` [P1] Command Palette dispara crash em 3 comandos de Settings, Workspace Cleanup usa RPC inexistente e Tasks Page mente sobre `gh`
- **Premissa quebrada:** Todos os comandos do Command Palette abrem alvos válidos de Settings/RPC e o preflight reporta estado real das ferramentas de tarefas.
- **Evidência:**
  - `CommandPaletteModal.tsx:446-508` chama `openSettingsPane('quick-setup' | 'mcp-plugins' | 'harpia-cli')`, que não existem em `SETTINGS_NAV_TARGETS` (`settings-navigation-types.ts:20-71`) -> lança `TypeError` em DEV e falha silenciosamente em PROD (`ui-slice-settings-actions.ts:22-28`).
  - `harpia-runtime-client.ts:1992,2005` chama `'workspace.cleanup.run'` em vez de `'workspace.cleanup'` (`crates/harpia-core/src/lib.rs:1550`).
  - `global-shortcut-actions.ts:118` chama `window.api.dashboard.openPopout()` (ausente na bridge -> no-op).
  - `harpia-runtime-client.ts:1026-1047` fixa `gh: { installed: true, authenticated: true }`, mas `github.createIssue` e mais 6 métodos faltam em `GITHUB_CONTRACTS` (`harpia-runtime-rpc-extended.ts:41-64`), e `linear.*`/`jira.*` são stubs estáticos sem chamar `connector.*` (`lib.rs:2756-2813`).
- **Impacto:** Comandos do Palette crasham/não abrem; Workspace Cleanup nunca encontra nada; "Create Issue" na página de Tasks cai em `method_not_found`.
- **Correção:** Registrar os 3 targets (ou mapear para os IDs válidos), corrigir `'workspace.cleanup'`, detectar `gh`/`glab` real no preflight e conectar/limitar ações de Tasks ao que está realmente suportado.

#### `P-IDE-14` [P2] File Watcher desconectado da UI + `files.rs`/`git_workflows.rs`/`fs_guard.rs` edge cases no Rust
- **Premissa quebrada:** Alterações externas/de agentes disparam `fs.changed` e atualizam abas/Explorer; symlinks e locks internos são tratados com segurança.
- **Evidência:**
  - `crates/harpia-core/src/lib.rs:811-858` (`NativeFileWatcher`) só alimenta `PolicyGate` e nunca emite `fs.changed`; `file.write` e `file.copy` tampouco emitem `fs.changed`; `HarpiaRuntimeClient.subscribe('files.watch')` e `web-filesystem-api.ts:194-196` são no-ops.
  - `crates/harpia-core/src/files.rs:381-395`: `delete_workspace_entry` segue symlinks e apaga o alvo em vez de remover o symlink.
  - `crates/harpia-core/src/git_workflows.rs:519-538,693-695,80-106`: bug de `git_push` com branch sem remote, escape de symlink em `discover_nested_git_repos`, esperas git sem timeout.
  - `crates/harpia-core/src/fs_guard.rs:34-48`: `path_write_locks` cresce indefinidamente sem eviction.
- **Impacto:** Editor/Explorer ficam defasados em relação a edições de agentes; exclusão de symlink pode deletar diretório externo; vazamento gradual de memória em `path_write_locks`.
- **Correção:** Emitir `fs.changed` no `NativeFileWatcher` e em `file.write`/`file.copy`, assinar `fs.changed` na bridge, usar `symlink_metadata` em `delete_workspace_entry` e corrigir os edge cases de `git_workflows.rs` e `fs_guard.rs`.

#### `P-IDE-15` [P2] Keybindings "Open JSON" / "Reveal file" são no-ops no Desktop
- **Premissa quebrada:** Botões de abrir/revelar `keybindings.json` abrem o arquivo real em disco.
- **Evidência:** `packages/studio-ui/src/renderer/src/web/preload-api/keybindings/web-keybindings-api.ts:134,239-240` grava em `localStorage` (`path: 'Browser local storage'`) e torna `openFile`/`revealFile` no-ops.
- **Impacto:** Botões visíveis na tela de atalhos não fazem nada ao clicar.
- **Correção:** Persistir `keybindings.json` no perfil do `harpia-core` (e abrir via `shell.openPath` no Desktop), ocultando o botão apenas no Web puro.

---

### Domínio 4: Contratos Bridge <-> Rust, Type Safety e Features Nativas do Harpia

#### `P-RPC-01` [P0] `@harpia/studio-ui` não tem `tsc --noEmit` (12 erros reais em `src/bridge/`) e `public.d.ts` diverge da implementação
- **Premissa quebrada:** `pnpm verify` / `pnpm typecheck` compila e verifica estaticamente toda a camada de ponte e UI.
- **Evidência:** `packages/studio-ui/package.json:6-17` não possui script `typecheck` nem `tsconfig.json`; `packages/studio-ui/public.d.ts:11-13` declara `constructor(transport)` enquanto `harpia-runtime-client.ts:155` exige `constructor(options: HarpiaRuntimeClientOptions)`. Rodar `tsc` em `src/bridge/` revela 12 erros reais (`harpia-runtime-client.ts:900,2250,2306,2307`, `harpia-agent-sessions.ts:147,362,365`, `harpia-runtime-rpc-extended.ts:295,310`, `harpia-telemetry.ts:561`).
- **Impacto:** Bugs triviais de contrato (como passar `BinaryFrame` para `TextDecoder.decode`) chegam em produção sem o compilador avisar.
- **Correção:** Criar `tsconfig.json` e script `typecheck` em `packages/studio-ui` (começando estrito em `src/bridge/` + `public.d.ts` e incluído em `pnpm verify`) e corrigir os 12 erros existentes.

#### `P-RPC-02` [P0] `worktree.set` e `repo.update` crasham o renderer (retorno sem envelope + parâmetro errado)
- **Premissa quebrada:** `worktree.set` retorna `{ worktree }` e `repo.update` retorna `{ repo }`, usando `id` no Rust.
- **Evidência:** `harpia-runtime-client.ts` e `harpia-runtime-rpc-extended.ts`: enviam `workspaceId`/`projectId` em vez de `id` para o Rust e devolvem o registro cru (ou `{ ok: true }`) sem o wrapper `{ worktree }` / `{ repo }`; além disso, `repo.create` lê `path` em vez de `parentPath` e não envelopa em `{ repo }`, `repo.checkCloneTarget` omite `.target`, `worktree.rm` descarta `force` e `worktree.forceDeleteBranch` lê `branch` em vez de `branchName`.
- **Impacto:** Renomear/configurar workspaces ou repositórios e clonar/deletar branches quebram ou lançam TypeError no store.
- **Correção:** Alinhar todos os parâmetros e envelopes de `worktree.*` e `repo.*` com os tipos de `packages/studio-ui/src/shared/**` e com `crates/harpia-protocol`.

#### `P-RPC-03` [P0] `skills.list` no Rust checa diretório errado no cold start (sempre retorna `[]`)
- **Premissa quebrada:** Skills instaladas no perfil ativo são descobertas imediatamente após reiniciar o app.
- **Evidência:** `crates/harpia-core/src/lib.rs:2902`: o fast-path de `skills.list` verifica `active_dir.join("skills")` em vez de `active_dir.join("extensions").join("skills")` (onde as skills realmente são instaladas). Além disso, `skills.install` na bridge omite `files`/`expectedTreeSha256`.
- **Impacto:** Skills desaparecem a cada reinicialização fria do app, e instalar skills pela UI falha na validação.
- **Correção:** Corrigir o caminho para `active_dir.join("extensions").join("skills")` no Rust e enviar o payload completo em `skills.install`.

#### `P-RPC-04` [P0] `mcp.server.add` sempre falha com Serde `InvalidParams` na UI nativa
- **Premissa quebrada:** Adicionar servidores MCP via MCP Plugins Hub ou Quick Setup envia `envSecretRefs` como mapa/objeto (`{}`).
- **Evidência:** `McpPluginsHubPage.tsx:331,396,420` e `QuickSetupInlineCards.tsx:346` passam `envSecretRefs: []` (array) para `mcp.server.add`, enquanto o Rust espera `BTreeMap<String, String>` (JSON object).
- **Impacto:** Impossível adicionar servidores MCP pelas telas nativas do Harpia.
- **Correção:** Passar `envSecretRefs: {}` (e tipar as chamadas usando `@harpia/protocol`).

#### `P-RPC-05` [P0] Seção `managed-sudo` nas Settings renderiza tela totalmente em branco
- **Premissa quebrada:** Toda seção registrada no menu de navegação de Settings tem um case correspondente em `SettingsDetailSections.tsx`.
- **Evidência:** `managed-sudo` está registrado em `settings-hubs.ts:228-235` e tem renderer em `settings-capability-section-renderers.tsx:274-284`, mas falta `case 'managed-sudo':` em `packages/studio-ui/src/renderer/src/components/settings/redesign/SettingsDetailSections.tsx:41-47`.
- **Impacto:** Clicar em "Managed Sudo" nas configurações abre uma área vazia (`null`).
- **Correção:** Adicionar `case 'managed-sudo':` no `switch` de `LazyCapabilitySections` (e adicionar teste automatizado garantindo 100% de paridade entre `settings-hubs.ts` e `SettingsDetailSections.tsx`).

#### `P-RPC-06` [P0] Mismatches de schema em `mapWorkspaceToWorktree`, `mapProjectToRepo`, `workspacePorts.scan`, `account.*`, `ssh.*`, `vault.sessions.search` e `stats.summary`
- **Premissa quebrada:** Todos os adaptadores da bridge leem os nomes exatos de campos serializados pelo Rust (`@harpia/protocol`).
- **Evidência:**
  - `mapWorkspaceToWorktree` / `mapProjectToRepo`: leem `isSlept`/`updatedAt`/`createdAt`/`isDefault` em vez de `isSleeping`/`updatedAtMs`/`createdAtMs`/`displayName`/`isArchived`.
  - `workspacePorts.scan`: retorna `ListeningPortInfo[]` cru sem os campos de `WorkspacePortScanResult` -> lança erro a cada 30s no polling de portas.
  - `ssh.hosts.list`: chama método inexistente (Rust registra `remote.ssh.list`).
  - `vault.sessions.search`: Rust retorna `{ hits, ... }` (objeto), mas bridge testa `Array.isArray(res)` (descarta resultados).
  - `account.remove` envia `{ accountId }` em vez de `{ id }`; `account.reorder` omite `provider`/`orderedIds`; `AgentAccountRecord` mapeia `email`/`active` em vez de `label`/`isSystemDefault`.
  - `stats.summary` lê `totalPrsCreated` em vez de `totalPRsCreated`; `files.readDir` lê `size` em vez de `sizeBytes`.
  - `harpia-telemetry.ts` envia `ok` em vez de `status` e descarta lotes que falham.
- **Impacto:** Estado de sleep/arquivamento de workspaces não reflete na UI, polling de portas gera erros a cada 30s, busca de sessões do vault e hosts SSH não funcionam, reordenar/remover contas falha.
- **Correção:** Substituir casts/objetos ad-hoc por importação direta dos tipos gerados em `@harpia/protocol` e corrigir cada adaptador.

#### `P-RPC-07` [P1] `default:` passthrough converte `null` e erros reais do Rust em `method_not_found` + cache envenenado
- **Premissa quebrada:** Erros de domínio/validação do Rust são propagados com seu código/mensagem reais e falhas transitórias não ficam presas em cache.
- **Evidência:**
  - `harpia-runtime-client.ts`: o `default:` passthrough trata retorno `null` ou erro de RPC do Rust como `method_not_found`, escondendo falhas reais de validação/execução.
  - `cachedFetch` grava erros transitórios no cache, bloqueando retentativas até expirar o TTL; `worktree.sleep`/`wake` têm race de invalidação de cache.
- **Impacto:** Diagnóstico impossível quando uma RPC falha no Rust e erros temporários travam a UI por vários segundos.
- **Correção:** Propagar código/mensagem originais do erro JSON-RPC (reservando `method_not_found` apenas para `-32601`), nunca cachear promessas rejeitadas e invalidar cache atomicamente após `sleep`/`wake`.

#### `P-RPC-08` [P1] `collab.member.upsert`/`delete` expostos no modo Hub mesmo ausentes no `harpia-hub`
- **Premissa quebrada:** A UI de Collab só expõe ações de gestão de membros quando o backend conectado as implementa.
- **Evidência:** UI de `TeamCollabPanel` permite chamar `collab.member.upsert`/`delete` conectado ao `harpia-hub`, onde essas rotas não estão implementadas.
- **Impacto:** Ações de gestão de equipe no modo Hub falham em runtime.
- **Correção:** Implementar as rotas (com ACL de `Owner`/`Admin`) no `harpia-hub` ou desabilitar explicitamente na UI quando o transporte estiver em modo Hub sem suporte.

#### `P-RPC-09` [P1] Testes de contrato (`harpia-runtime-contracts.test.ts` e `harpia-runtime-rpc-coverage.test.ts`) mockam shapes inventados em vez de usar `@harpia/protocol`
- **Premissa quebrada:** Os testes de contrato da bridge provam compatibilidade real contra os tipos serializados pelo Rust.
- **Evidência:** Os mocks de transporte nos testes unitários da bridge inventam payloads no estilo Orca (ex.: `{ hits }` para `memory.search`, `{ commits }` etc.) em vez de usar fixtures tipadas de `@harpia/protocol` ou o binário real do `harpia-core`.
- **Impacto:** Os testes passam 100% verdes mesmo quando o Rust retorna um formato completamente diferente em produção.
- **Correção:** Tipar o mock do transporte estritamente com `@harpia/protocol` e adicionar testes de integração de contrato rodando contra `harpia serve` real para os fluxos críticos.

---

### Domínio 5: Identidade Desktop vs Web, Tauri OS Bridges e Cross-Platform

#### `P-DESK-01` [P0] `window.__ORCA_WEB_CLIENT__ = true` incondicional + race de import quebram ~200+ features no Desktop e a barra de título
- **Premissa quebrada:** No Tauri Desktop, a UI sabe que está rodando em modo Desktop nativo (com todas as capacidades desktop e chrome correto por OS); no Web, sabe que está no navegador desde antes do primeiro import.
- **Evidência:**
  - `packages/studio-ui/src/bridge/install-harpia-api.ts:55-56`: define `window.__ORCA_WEB_CLIENT__ = true` tanto no Desktop Tauri quanto no Web.
  - `StudioAppRoot.tsx:15,116` importa `App` -> `app-window-chrome.ts:11-24` e `App.tsx:109` **antes** de `installHarpiaStudioApi()` rodar: `hasCustomTitleBar` e `hasMacTrafficLights` congelam com `isWebClient: false` (gerando botões de janela mortos + gap de 80px no Web), enquanto `RightSidebar.tsx:70-73` avalia no render (`false`), causando sobreposição de `<WindowControls>` no Desktop.
  - `apps/desktop/src-tauri/tauri.conf.json:38`: define `"decorations": false` sem `titleBarStyle: "Overlay"`, deixando usuários **macOS Desktop sem nenhum botão fechar/minimizar/maximizar** e com um espaço vazio de 80px.
  - ~200+ gates `isWebClientLocation()` / `isPairedWebClientWindow()` desativam no Desktop: `Mod+F` no Native Chat (`use-native-chat-find.ts:170,240`), Floating Workspaces, Plugins rail, Caffeinate, controles desktop do `AgentsPane`, panes de Settings (`ssh`, `browser`, `computer-use`, `voice`, `workspace-cleanup`, `plugins`, `advanced`, deixando o hub `agent-tools` vazio), `RetainedPaneHost` CSS anchor e ações de Copy/Download no File Explorer.
- **Impacto:** O app Desktop Tauri se comporta como um cliente Web capado, e o chrome da janela quebra tanto no macOS quanto no Web.
- **Correção:** Introduzir flag explícita de ambiente (`desktop` vs `web`) definida antes do carregamento da UI (via script de boot / `isTauri()`), só setar `__ORCA_WEB_CLIENT__ = true` em `apps/web`, configurar `titleBarStyle: "Overlay"` no macOS (ou `decorations: true` nativo quando apropriado) e corrigir o timing de inicialização de `app-window-chrome.ts`.

#### `P-DESK-02` [P0] Shell, File/Folder Pickers nativos, Editor Externo e Gerenciador de Arquivos são no-ops ou `window.open()` quebrado
- **Premissa quebrada:** Escolher pasta de projeto, anexar imagem/arquivo, abrir link externo, abrir no Finder/Explorer e abrir no VS Code/Cursor funcionam nativamente no Desktop.
- **Evidência:** `web-shell-api.ts:29-48`, `web-repositories-api.ts:52-54`, `web-app-api.ts:60-61`, `apps/desktop/src-tauri/src/lib.rs`:
  - `pickFolder`, `pickDirectory`, `pickImage`, `pickAttachment` retornam `null`.
  - `openInFileManager` e `openInExternalEditor` retornam `{ ok: true }` sem fazer nada.
  - `openPath`, `openUrl`, `openFileUri` chamam `window.open(...)`, mas `apps/desktop/src-tauri/src/lib.rs` não possui handler `on_new_window` nem `tauri-plugin-opener` / `tauri-plugin-dialog`.
- **Impacto:** O usuário não consegue nem selecionar uma pasta local para adicionar um repositório no Desktop usando o botão "Browse".
- **Correção:** Instalar e conectar `tauri-plugin-dialog` e `tauri-plugin-opener` (mais comando Rust seguro para abrir editor externo configurado e revelar pasta no file manager) e rotear `shell.*` / `pick*` para eles no Desktop.

#### `P-DESK-03` [P0] Drag-and-Drop nativo do Tauri v2 engole todos os drops de arquivos do OS
- **Premissa quebrada:** Arrastar um arquivo/imagem do Finder/Explorer/Nautilus para o chat ou editor anexa ou abre o arquivo.
- **Evidência:** `apps/desktop/src-tauri/tauri.conf.json:29-42` mantém `dragDropEnabled: true` (que suprime eventos HTML5 `drop`), `apps/desktop/src-tauri/src/lib.rs:323-331` nunca escuta `WindowEvent::DragDrop`, e `use-os-file-drop-owner.ts:171-181` espera evento HTML5 `drop` + `fs.getPathForFile` do Electron.
- **Impacto:** Nenhum drag-and-drop vindo do sistema operacional funciona no app Desktop.
- **Correção:** Escutar `WindowEvent::DragDrop` no Tauri, emitir evento estruturado (`harpia:os-file-drop`) com os caminhos reais para a UI e integrá-lo ao `use-os-file-drop-owner.ts` (ou desativar `dragDropEnabled` onde HTML5 drop puro bastar, ciente de que paths absolutos exigem o evento do Tauri).

#### `P-DESK-04` [P1] Ciclo de vida da janela, drag da barra de título, transparência e fechamento sujo
- **Premissa quebrada:** Fechar a janela pede confirmação se houver trabalho pendente, encerra PTYs e limpa `control.json`; arrastar a titlebar só ocorre em áreas vazias; a janela não sofre bugs de compositor.
- **Evidência:**
  - Ausência de `WindowEvent::CloseRequested` para prompt de trabalho não salvo; `app.quit()` é no-op; `RunEvent::Exit` deixa `control.json` obsoleto e PTYs órfãos.
  - `StudioAppRoot.tsx:25-55`: heurística global `clientY <= 42` captura cliques em modais/popovers abertos no topo da tela e entra em race com duplo clique (que em `:50` também contorna `maximizeListeners`).
  - `tauri.conf.json:38,40`: `transparent: true` + `decorations: false` + `macOSPrivateApi: true` na janela `"main"` causa artefatos de resize/snap no WebKitGTK (Linux) e WebView2 (Windows).
- **Impacto:** Modais no topo da tela arrastam a janela sem querer, fechar o app deixa processos e `control.json` zumbis, e Linux/Windows sofrem glitches de janela.
- **Correção:** Usar atributo oficial `data-tauri-drag-region` apenas no header real (removendo `clientY <= 42`), desabilitar `transparent: true` na janela principal, implementar `CloseRequested` / `app.quit()` e limpeza ordenada de PTYs + `control.json` no shutdown.

#### `P-DESK-05` [P1] Clipboard de imagens/seleção primária e Notificações nativas não funcionam
- **Premissa quebrada:** Colar imagem no chat/editor funciona em macOS/Linux/Windows e o app envia notificações nativas quando um agente termina ou precisa de aprovação.
- **Evidência:**
  - RPCs `clipboard.*` de upload de imagem não estão implementadas; seleção primária do Linux é rejeitada; `navigator.clipboard` dispara popups de permissão no WKWebView e falha no WebKitGTK.
  - `web-notifications-api.ts` retorna `not-supported` (sem `tauri-plugin-notification` nem Web Notification API / alerta sonoro).
- **Impacto:** Colar prints no chat falha e o usuário não é avisado quando um agente longo termina ou pede aprovação em background.
- **Correção:** Integrar `tauri-plugin-clipboard-manager` (incluindo leitura de imagem -> arquivo/blob) e `tauri-plugin-notification` no Desktop + Web Notification API no Web.

#### `P-DESK-06` [P1] Hardcodes de plataforma (Linux/POSIX/Darwin) quebram Windows e macOS
- **Premissa quebrada:** Caminhos de arquivo, shields de sandbox, detecção de shells e permissões respeitam o OS real do host.
- **Evidência:**
  - `install-harpia-api.ts:336-375`: `cliVault.getShieldStatus` fixa `platform: 'linux'` / `'bubblewrap'` ignorando `macos`/`seatbelt` e `windows`/`appcontainer` vindos do Rust, e `updateShieldConfig` não chama nenhuma RPC.
  - `harpia-runtime-client.ts:852-855`: concatena caminhos com `/` POSIX (quebrando caminhos `C:\...` no Windows).
  - `harpia-runtime-client.ts:1737-1745`: fixa `host.{wsl,pwsh,gitBash}.isAvailable = false`.
  - `harpia-runtime-client.ts:2010-2020`: fabrica permissões TCC do macOS como `true`; `web-storage.ts:17-25` usa `'darwin'` como fallback para User-Agents desconhecidos.
- **Impacto:** Funcionalidades de arquivo, terminal e Secret Shield quebram no Windows e enganam usuários no macOS.
- **Correção:** Propagar plataforma/capacidades reais vindas do `harpia-core` (`runtime.info`), normalizar separadores de caminho para formato cross-platform (POSIX relativo dentro do workspace + join nativo no Rust) e conectar `updateShieldConfig` à RPC real.

---

### Domínio 6: Persistência Split-Brain, Startup Hydration, Push Events e SQLite Recovery

#### `P-SYNC-01` [P0] Startup Hydration executa duas vezes em todo boot (abortando e reiniciando o boot)
- **Premissa quebrada:** As referências de ações do store selecionadas por `selectStartupActions` são estáveis durante o carregamento dos lazy slices.
- **Evidência:** `packages/studio-ui/src/renderer/src/store/lazy-slice.ts:55-65` substitui referências de funções no store via `set(patch)` quando `initGitHubCache` hidrata (`lazy-slices-catalog.ts:166`). Isso muda a identidade de `actions` em `startup-actions-selector.ts:53`, disparando novamente o `useEffect([actions])` em `use-app-startup-hydration.ts:93,380-396`, que aborta a primeira hidratação e roda toda a sequência de boot uma segunda vez.
- **Impacto:** Boot duplicado em toda abertura do app, chamadas RPC redundantes e condições de corrida na restauração do workspace ativo.
- **Correção:** Manter wrappers estáveis para ações lazy (ou guardar referência em `useRef` / disparar hidratação com efeito de montagem única controlada) e adicionar teste unitário garantindo que `useAppStartupHydration` execute exatamente 1 vez.

#### `P-SYNC-02` [P0] Persistência Split-Brain (`localStorage` vs Rust SQLite) e Perfis totalmente stubados
- **Premissa quebrada:** Settings, UI State, Perfis, Global Rules, Bundled Skills e Onboarding têm uma única fonte de verdade no `harpia-core` (compartilhada entre Desktop, Web e CLI).
- **Evidência:**
  - **Settings:** `web-settings-api.ts` / `web-preferences-store.ts` grava tudo em `localStorage['orca.web.settings.v1']` e sincroniza apenas ~7 chaves com `settings.update` no Rust; `settings.getAgentLaunch` retorna defaults fixos e `settings.mutateAgentLaunch` lê `current.agentLaunch` em vez de `current.entries.agentLaunch` (sobrescrevendo chaves).
  - **UI State:** `uiState.get`/`uiState.save` no Rust (`lib.rs:3743-3775`) nunca é chamado; `ui.get`/`ui.set` escreve em duas chaves conflitantes de `localStorage` (`harpia.ui.state` e `orca.web.ui.v1`).
  - **Profiles:** `web-orca-profiles-api.ts` é stub (`multiProfileUi: false`) e nunca chama `profile.list`/`create`/`switch` do Rust.
  - **Outros:** Global rules (`harpia.globalRules.linked.v1`), bundled skills (`harpia.bundledSkills.v1` com `computeFakeSha256Hex`), sessão de workspace (`orca.web.workspaceSession.v1`) e onboarding (`install-harpia-api.ts:160` faz patch em `onboarding.getState` errado em vez de `onboarding.get`) ficam presos ao `localStorage` da origem do navegador.
- **Impacto:** Mudar uma configuração na UI não surte efeito no daemon/CLI; trocar de porta/origem perde tudo; trocar perfil não existe; `mutateAgentLaunch` apaga configurações anteriores.
- **Correção:** Promover `harpia-core` SQLite como fonte de verdade única para Settings, UI State, Profiles, Onboarding e Global Rules (usando `localStorage` apenas como cache efêmero de splash/tema inicial), corrigir `onboarding.get` e `current.entries.agentLaunch`.

#### `P-SYNC-03` [P1] 15 tópicos push do Rust sem nenhum assinante na UI + ~180 `on*` listeners no-op
- **Premissa quebrada:** Mudanças feitas pela CLI, por outros clientes ou por tarefas em background refletem imediatamente na UI aberta via eventos push.
- **Evidência:** 15 tópicos emitidos pelo Rust (`settings.changed`, `ui.state.changed`, `fs.changed`, `ui.command`, `ratelimit.updated`, `orchestration.progress`, `control.audit.entry`, `webhook.received`, `collab.*`, `studio.draft.*`, `hub.*`) não têm assinante na `studio-ui`. Inversamente, `account.changed` é assinado no TS (`harpia-runtime-client.ts:2168`), mas nunca emitido pelo Rust. Além disso, `useAgentControlBridge` (`ui.command`) existe apenas na antiga `packages/ui` e não está montado em `StudioAppRoot.tsx`.
- **Impacto:** Comandos disparados pela CLI (`harpia`), atualizações de rate limit, progresso de orquestração, auditoria e mudanças de settings não aparecem sem reload manual.
- **Correção:** Assinar os eventos críticos de push no `HarpiaRuntimeClient` (e emitir `account.changed` no Rust quando contas mudarem) e montar o bridge de `ui.command` em `StudioAppRoot.tsx`.

#### `P-SYNC-04` [P1] Confiabilidade do transporte: race inicial no `TauriTransport`, sem reconnect no `WebSocketTransport` e `RecvError::Lagged` silencioso
- **Premissa quebrada:** Eventos iniciais no boot não são perdidos, quedas momentâneas de rede/servidor reconectam automaticamente e atrasos de broadcast disparam resync.
- **Evidência:**
  - `packages/protocol/src/transport.ts:77-136`: `TauriTransport` registra `listen()` de forma assíncrona sem aguardar conclusão antes de liberar chamadas, perdendo eventos iniciais e primeiros frames de PTY.
  - `packages/protocol/src/transport.ts:394-410`: `WebSocketTransport` não possui auto-reconnect com backoff nem reinscrição de tópicos após desconexão.
  - `crates/harpia-core` / `harpia-server`: `RecvError::Lagged` no broadcast channel descarta frames silenciosamente sem notificar o cliente para resincronizar.
- **Impacto:** Sessões web morrem definitivamente em qualquer blip de rede/restart do servidor e frames iniciais de PTY/eventos somem intermitentemente.
- **Correção:** Aguardar registro de listeners no `TauriTransport` antes de concluir `connect()`, implementar reconexão automática + reinscrição no `WebSocketTransport` e emitir evento `resync.required` quando ocorrer `RecvError::Lagged`.

#### `P-SYNC-05` [P1] 7 bancos SQLite secundários abrem `READ_ONLY` sem `busy_timeout` nem quarentena de corrupção
- **Premissa quebrada:** Após um crash abrupto (falta de luz / `SIGKILL`), todos os bancos SQLite WAL se recuperam de forma segura sem travar o app.
- **Evidência:** 7 stores secundários (`agents_store`, `extensions`, `orchestration`, `bots`, `automations`, `connectors`, `remote`) abrem bancos existentes com `SQLITE_OPEN_READ_ONLY`, sem `busy_timeout` e sem rotina de quarentena em corrupção.
- **Impacto:** Após um desligamento sujo com arquivo `-wal` pendente, o SQLite retorna `SQLITE_READONLY_RECOVERY`, potencialmente travando provedores `SafetyHoldProvider` (fail-closed) e impedindo o uso do app.
- **Correção:** Padronizar a abertura de todos os stores SQLite através de um helper compartilhado com modo read-write adequado para WAL recovery, `PRAGMA busy_timeout = 5000` e quarentena segura em caso de corrupção irrecuperável.

---

### Domínio 7: Build, Empacotamento, Release Pipeline e Distribuição

#### `P-REL-01` [P0] `mainBinaryName: "harpia"` no Desktop Prod colide com `harpia-cli` e quebra hooks do Policy Gate
- **Premissa quebrada:** O executável da GUI Desktop e o binário CLI `harpia` são distintos (ou o binário despacha argumentos CLI), e o instalador Desktop empacota o `harpia-cli` para hooks de agentes.
- **Evidência:**
  - `apps/desktop/src-tauri/tauri.prod.conf.json:3`: define `"mainBinaryName": "harpia"`.
  - `crates/harpia-core/src/policy_gate.rs:3907-3915` (`resolve_harpia_hook_bin()`): retorna `current_exe()` sempre que o stem do binário for `"harpia"`.
  - `apps/desktop/src-tauri/src/main.rs:3-5`: não processa argumentos CLI (sempre inicia o app GUI Tauri).
  - Além disso, no Linux `.deb`, `/usr/bin/harpia` sobrescreve/sombreia o binário CLI, e os bundles Desktop não incluem `harpia-cli` em `externalBin`.
- **Impacto:** Em produção Desktop, **cada invocação de hook do Policy Gate (ex.: Claude PreToolUse) abre uma nova janela GUI do Harpia** em vez de executar `harpia policy hook`, quebrando a proteção de agentes.
- **Correção:** Renomear o binário GUI para `harpia-desktop` (ou `harpia-studio`), empacotar `harpia-cli` como `externalBin` (sidecar) no bundle Desktop e ajustar `resolve_harpia_hook_bin()` para localizar o sidecar/binário CLI real sem confundir com a GUI.

#### `P-REL-02` [P0] `.github/workflows/release.yml` quebra os 4 targets de release e embute canal errado no build preview
- **Premissa quebrada:** O workflow de release gera instaladores assinados para macOS (arm64/x64), Windows e Linux com o canal (`prod`/`preview`) correto no frontend e no Tauri.
- **Evidência:**
  - `.github/workflows/release.yml:117,123`: define `projectPath: apps/desktop` e depois passa `--config apps/desktop/src-tauri/tauri.${{ steps.meta.outputs.channel }}.conf.json`, que resolve para `apps/desktop/apps/desktop/src-tauri/...` (arquivo inexistente -> falha garantida em todos os 4 targets).
  - `.github/workflows/release.yml:68-89`: executa `pnpm build:desktop:frontend` na linha 69 **antes** de `steps.meta` resolver `CHANNEL` nas linhas 71-89, gravando `__HARPIA_CHANNEL__ = "prod"` dentro dos builds `preview`.
- **Impacto:** Impossível cortar uma release automatizada; builds preview reportam canal `prod`.
- **Correção:** Mover o step `meta` para antes do `pnpm build:desktop:frontend` (passando `HARPIA_CHANNEL` / `HARPIA_BUILD_CHANNEL`), e corrigir `--config` para `src-tauri/tauri.${{ steps.meta.outputs.channel }}.conf.json`.

#### `P-REL-03` [P1] Distribuição de licenças open-source incompleta e auto-updater ausente
- **Premissa quebrada:** Os arquivos `LICENSE`, `NOTICE` e `THIRD_PARTY_LICENSES.txt` entram no bundle, a tela de Open Source Licenses exibe o texto (`AGENTS.md`), e o auto-updater assinado funciona.
- **Evidência:**
  - `.github/workflows/release.yml:95-100` copia `LICENSE`/`NOTICE`/`THIRD_PARTY_LICENSES.txt` para `src-tauri/`, mas `apps/desktop/src-tauri/tauri.conf.json:49-59` omite `bundle.resources` e `licenseFile`.
  - `StudioAppRoot.tsx:108-113` recebe e descarta `thirdPartyLicensesText` (sem tela de Open Source Licenses).
  - `tauri-plugin-updater` não está instalado no Cargo/Tauri apesar de `TAURI_SIGNING_PRIVATE_KEY` existir em `release.yml:108-109`.
- **Impacto:** Compliance de licenças incompleto nos instaladores e usuários não recebem atualizações automáticas.
- **Correção:** Declarar os arquivos em `bundle.resources`/`licenseFile`, renderizar a tela de Open Source Licenses a partir de `thirdPartyLicensesText` e instalar/configurar `tauri-plugin-updater` (ou remover a expectativa de auto-update do MVP até estar pronto).

#### `P-REL-04` [P1] `node-crypto-shim.ts` crasha em acesso LAN HTTP (`http://192.168.x.x:4173`)
- **Premissa quebrada:** O app web (`harpia serve`) funciona em rede local (HTTP não-HTTPS) sem depender de `crypto.randomUUID()` indisponível em contexto não-seguro.
- **Evidência:** `packages/studio-ui/src/bridge/node-crypto-shim.ts:1-34` exporta apenas `createHash('sha256')` e delega direto para `crypto.randomUUID()` (que é `undefined` em origens HTTP não-localhost); também não implementa `randomBytes`, `timingSafeEqual`, `sha384`/`sha512`.
- **Impacto:** Abrir o `harpia serve` de outro computador/celular na rede local crasha a UI ao gerar UUIDs.
- **Correção:** Implementar fallback via `crypto.getRandomValues` (disponível mesmo em HTTP) para UUID v4 e `randomBytes` no `node-crypto-shim.ts`.

#### `P-REL-05` [P1] Bundle de 101 MB em `dist/assets` + chunk principal de 3.9 MB + cache quebrado no Vite watch
- **Premissa quebrada:** O build de produção é enxuto, faz code-splitting limpo e recarrega corretamente em modo watch.
- **Evidência:**
  - `apps/desktop/vite.config.ts:166` e `apps/web/vite.config.ts:187` mascaram o alerta elevando `chunkSizeWarningLimit: 4000`.
  - `dist/assets` soma 101 MB (19 MB de locales não-ingleses, 3.1 MB de `heic-to`, gramática `emacs-lisp` duplicada e módulos mortos do Orca).
  - Cache `staticEntryModules` nunca reseta em modo watch; alias hardcoded para `node_modules/@xterm/addon-ligatures`.
- **Impacto:** Instaladores inflados, carregamento inicial lento (especialmente no `harpia serve` remoto) e builds watch inconsistentes.
- **Correção:** Podar módulos mortos do Orca, carregar locales/gramáticas sob demanda, corrigir o reset de `staticEntryModules` em watch e substituir alias hardcoded por resolução padrão de pacote.

---

### Domínio 8: Deriva do Fork Orca, Superfícies Mortas e Branding

#### `P-FORK-01` [P1] Superfícies mortas do ecossistema Orca ainda expostas na UI (Cloud, Mobile, Relay, VM, WakaTime, Paired Servers, Bots, WSL-Move)
- **Premissa quebrada:** O MVP do Harpia expõe apenas features reais ou claramente marcadas como em breve, sem telas quebradas herdadas do Orca.
- **Evidência:** Telas e entradas de Settings/Sidebar/Status Bar herdadas do Orca (`orca-account`, `mobile`, `relay`, `vm`, `wakatime`, `paired-servers`, `bots`, `wsl-move`, protocolos `orca://` não registrados, transportes HTTP/1.1 específicos de Electron) continuam acessíveis e falham ou apontam para serviços inexistentes.
- **Impacto:** Usuários clicam em opções visíveis no app que não funcionam ou exibem erros confusos de um produto diferente.
- **Correção:** Ocultar/desativar via feature flag explícita de produto (`HARPIA_MVP_FEATURES`) todas as superfícies Orca-only fora do escopo do MVP, mantendo apenas o que tem backend real no `harpia-core`.

#### `P-FORK-02` [P1] Vazamento de branding do Orca e defaults pessoais de desenvolvedor no código
- **Premissa quebrada:** Toda referência visível, URL de instalação, CLI e default de formulário pertence ao Harpia Studio e é genérica.
- **Evidência:**
  - `MobileSettingsPane.tsx:14-15`: aponta para Orca IDE na App Store e `orca.dev`.
  - `ORCA_BUILD_COMMIT`: gera comandos `npx skills` quebrados apontando para `github.com/stablyai/orca/tree/harpia-prod`.
  - `web-cli-api.ts:7`: retorna `orca-ide` / `orca` como nome da CLI.
  - `HarpiaHubSettingsPane.tsx:106-107` e `TeamCollabPanel.tsx:1088`: trazem defaults pessoais hardcoded (`'Joao'`, `'joao'`, `'Kermit'`).
- **Impacto:** Quebra credibilidade profissional do lançamento público e gera comandos quebrados para o usuário copiar.
- **Correção:** Remover todos os links/strings de Orca e defaults pessoais, apontar CLI para `harpia` e URLs de skills/docs para `Harpia-Studio/harpia` / `getharpia.dev`.

#### `P-FORK-03` [P2] Resíduos de `packages/ui` legada vs `packages/studio-ui`
- **Premissa quebrada:** Código compartilhado (como `useAgentControlBridge`) vive em um único pacote ativo, sem duplicação ou funcionalidades presas no pacote antigo.
- **Evidência:** `useAgentControlBridge` (`ui.command`) existe apenas na antiga `packages/ui` e não foi portado para `packages/studio-ui` / `StudioAppRoot.tsx`.
- **Impacto:** Recursos implementados no backend ficam inacessíveis na UI principal.
- **Correção:** Portar `useAgentControlBridge` (e qualquer hook ativo remanescente) para `packages/studio-ui` e auditar se `packages/ui` pode ser aposentado ou reduzido ao mínimo.

---

## 4. Ordem Recomendada de Execução (Ondas de MVP)

Para corrigir tudo de forma limpa, sem retrabalho e sem quebrar o que já funciona, a ordem ideal respeitando dependências técnicas é:

### Onda 0 - Blindagem de Segurança P0 & Pipeline de Release (Bloqueadores Críticos)
- `P-SEC-01`, `P-SEC-02`: Fechar leitura/escrita arbitrária em `studio.*`/`file.*` e isolamento de `terminal.create` para agentes.
- `P-SEC-03`: Pinning de chave pública + inclusão de `resumePrompt` no transcript assinado do PQ Auto-Resume.
- `P-SEC-04`: Fila FIFO, digitação real de `challengeCode` (sem broadcast), `event.isTrusted` e escape de pedidos expirados nos modais de aprovação.
- `P-SEC-05`: Eliminar XSS em `/collab/review/{token}` e corrigir CSP no `harpia-server`.
- `P-SEC-06`: Conectar CRUD real de Vault / API Keys / CLI Vault / Secret Bindings e fail-closed em `getShieldStatus`.
- `P-REL-01`, `P-REL-02`: Separar binário GUI (`harpia-desktop`) do sidecar `harpia-cli`, corrigir `resolve_harpia_hook_bin()` e consertar `.github/workflows/release.yml`.

### Onda 1 - Fundação de Tipagem, Identidade Desktop vs Web e Resolução de Worktree
- `P-RPC-01`: Adicionar `tsconfig.json` + `typecheck` em `packages/studio-ui` (integrado ao `pnpm verify`) e zerar os 12 erros atuais + `public.d.ts`.
- `P-IDE-01`: Unificar `ctx.resolveWorktreeId` e `resolve_studio_root` para IDs compostos `"id:<projectId>::<path>"` (destrava ~20+ RPCs de uma vez).
- `P-DESK-01`: Separar identidade `desktop` vs `web` antes do primeiro import, consertar chrome/traffic lights macOS e destravar as ~200+ features desktop.
- `P-SYNC-01`: Eliminar double-boot da startup hydration causada pela troca de referências em `lazy-slice.ts`.

### Onda 2 - Fluxos Core da IDE + PTY + Chat Persistence (Experiência Diária)
- `P-PTY-01`, `P-PTY-04`: Consertar streaming PTY ponta a ponta (`handle`, `multiplex`, `BinaryFrame`, `send`, `resize`, scrollback, `exitCode`, kill de process group e shell integration).
- `P-PTY-02`, `P-PTY-03`: Persistir turnos em `agent_journal`, hidratar histórico de chat, corrigir streaming `nativeChat.subscribe` e separar `agent.catalog` de `agent.installed`.
- `P-IDE-02`, `P-IDE-03`, `P-IDE-04`, `P-IDE-12`: Suporte real a binários (`binary_file` + `readChunk`/`readPreview`), staged upload >720 KB, `diskPrecondition` CAS, `createFile` (`EEXIST`), cópia de pastas e `pathsExist`.
- `P-IDE-05`, `P-IDE-06`, `P-IDE-10`, `P-IDE-11`: Consertar Git History, Branch/Commit Compare & Diff, `switchBranch`/`checkout`, propagação de erros em `push`/`pull`/`fetch`/`rebase`, `git.status` real (`ahead`/`behind`/`oldPath`/`--untracked-files=all`) e RPCs secundárias.
- `P-IDE-07`: Implementar `file.listAll` recursivo no Rust e consertar `Cmd+P` (`files.searchPaths`) e `Cmd+Shift+F` (`files.search`).

### Onda 3 - Páginas de Produto, Persistência Única, Push Events e Tauri OS Bridges
- `P-IDE-08`, `P-IDE-09`, `P-IDE-13`: Consertar Automations CRUD + `runNow`, AI Memory completo, 3 comandos do Command Palette, `workspace.cleanup` e preflight/Tasks.
- `P-RPC-02` a `P-RPC-08`: Corrigir `worktree.set`/`repo.update`, `skills.list` cold start, `mcp.server.add` (`envSecretRefs: {}`), tela `managed-sudo`, adaptadores de schema (`workspacePorts`, `ssh`, `vault.sessions`, `account`, `stats`), passthrough/cache e `collab.member`.
- `P-DESK-02`, `P-DESK-03`, `P-DESK-04`, `P-DESK-05`, `P-DESK-06`: Plugins Tauri (`dialog`, `opener`, `clipboard-manager`, `notification`), `WindowEvent::DragDrop`, ciclo de vida da janela, `data-tauri-drag-region` e correções Windows/macOS.
- `P-SYNC-02`, `P-SYNC-03`, `P-SYNC-04`, `P-SYNC-05`, `P-IDE-14`: Unificar persistência no SQLite, conectar eventos push + `fs.changed` + `useAgentControlBridge`, reconnect no WS, `TauriTransport` sem race e abertura segura dos 7 bancos SQLite secundários.

### Onda 4 - Hardening Complementar de Segurança & Hub
- `P-SEC-07`, `P-SEC-08`, `P-SEC-09`, `P-SEC-10`: Fail-closed no PQ Hub, bloqueio de `Admin -> Owner`, selagem de seeds/invites, proteção contra DoS/spoofing no Hub, parser de comandos compostos no Policy Gate, CLI fail-closed, correções do Managed Sudo e autenticação `HARPIA_AUTH_TOKEN` no `apps/web`.

### Onda 5 - Limpeza do Fork, Empacotamento, Contratos Reais e E2E Golden Paths
- `P-FORK-01`, `P-FORK-02`, `P-FORK-03`, `P-IDE-15`: Esconder superfícies mortas do Orca, limpar branding/defaults pessoais e consolidar `packages/ui`.
- `P-REL-03`, `P-REL-04`, `P-REL-05`: Licenças no bundle + tela Open Source Licenses, fallback `getRandomValues` no `node-crypto-shim.ts` e enxugamento do bundle de 101 MB.
- `P-RPC-09`: Migrar mocks de contrato para `@harpia/protocol` real e expandir `scripts/e2e/interactive-prod-e2e.mjs` com **Golden Paths reais** (abrir repo, editar/salvar texto e >720 KB, abrir PNG sem corromper, `Cmd+P`, `Cmd+Shift+F`, Git diff/stage/commit/branch, abrir PTY e rodar comando, rodar turno de chat + reload com histórico preservado, criar/deletar Automation e AI Memory, testar Settings/Managed Sudo/MCP/Vault).

---

## 5. Definição de "Pronto para MVP" (Critérios Verificáveis)

O MVP só deve ser considerado pronto quando **todos** os critérios abaixo forem comprovados:

1. **Zero P0 aberto:** Todos os 31 itens `P0` deste documento corrigidos com teste de regressão dedicado (e teste negative-control para cada item `P-SEC-*`).
2. **Typecheck 100% real:** `pnpm verify` executa `tsc --noEmit` também em `packages/studio-ui` (`src/bridge` + `public.d.ts`), com 0 erros e 0 casts perigosos (`as never` / `.catch(() => ({ ok: true }))`).
3. **Gates do repositório verdes:** `pnpm verify`, `cargo test --workspace`, `cargo clippy --workspace --all-targets` e `sh scripts/lint/run.sh check` 100% verdes.
4. **Golden Paths E2E aprovados:** Suíte E2E interativa passando contra o build de produção real (`harpia serve --web-dir apps/web/dist`) + smoke test manual/automatizado no binário Desktop Tauri (macOS/Linux/Windows) com zero `pageerror`, zero `console.error` real e zero Error Boundaries.
5. **Release dry-run validado:** Empacotamento Tauri verificado com sidecar `harpia-cli`, licenças no bundle e canal (`prod`/`preview`) correto.
