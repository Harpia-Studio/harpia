# Fluxo do fork (`J-Pster/t3code`)

Este repositório usa uma estrutura de **3 camadas** para manter a sua versão pessoal (`pster-main`) em uso diário enquanto cada feature ou correção fica isolada e pronta para virar PR limpo no `pingdotgg/t3code` (`upstream`).

**Regra de ouro:** nunca crie uma branch nova a partir da `pster-main`. Toda branch (`feat/*`, `fix/*` ou `fork/*`) nasce sempre de `upstream/main`.

---

## As 3 camadas

| Branch            | Remoto              | Papel                                                           | Recebe commits diretos?                   |
| ----------------- | ------------------- | --------------------------------------------------------------- | ----------------------------------------- |
| `main`            | `origin/main`       | Espelho puro de `upstream/main` (`pingdotgg/t3code`)            | Nunca (só fast-forward)                   |
| `feat/*`, `fix/*` | `origin`            | Uma mudança isolada por branch, limpa para o upstream           | Sim (sempre saindo de `upstream/main`)    |
| `fork/*`          | `origin`            | Mudanças estritamente pessoais do fork (nunca vão pro upstream) | Sim (sempre saindo de `upstream/main`)    |
| `pster-main`      | `origin/pster-main` | Branch de integração que você compila e usa no dia a dia        | Só merges (`--no-ff`) das branches ativas |

### Branches ativas na `pster-main`

Atualize esta lista quando adicionar, concluir ou descartar uma branch:

- `fork/workflow-guide` — este guia do fork (somente pessoal)
- `feat/side-by-side-preview` — preview instalável lado a lado com o T3 prod (Draft PR #1 no `J-Pster/t3code`)
- `feat/multi-root-workspaces` — ciclo completo de worktrees multi-root, defaults em `t3.json`, hooks de setup/settle e MCP tools (Draft PR #2 no `J-Pster/t3code`)
- `fix/linux-glibc-ceiling-override` — env `T3CODE_LINUX_GLIBC_CEILING` para builds locais em distros com glibc > 2.39

---

## 1. Começar uma feature ou bug fix novo

```sh
git fetch upstream
git checkout -b feat/nome-da-feature upstream/main
# ou fix/nome-do-bug
```

Depois de desenvolver e validar (`vp run check:changed`):

```sh
git push -u origin feat/nome-da-feature
```

- **Se for bug fix elegível pelo `CONTRIBUTING.md`:** pode abrir o PR direto contra `pingdotgg/t3code` (`main`).
- **Se for feature:** abra um **Draft PR no seu próprio fork (`J-Pster/t3code`)** apontando para **`main`** (nunca clique em Merge nesse Draft PR; ele serve como vitrine do diff limpo e guarda título, descrição e provas prontos para o upstream).

```sh
gh pr create --repo J-Pster/t3code --base main --head feat/nome-da-feature --draft
```

Para começar a usar na hora na sua branch pessoal:

```sh
git checkout pster-main
git merge --no-ff feat/nome-da-feature
git push origin pster-main
```

---

## 2. Atualizar com o `pingdotgg/t3code` (`upstream/main`)

1. Atualize o espelho `main`:

```sh
git fetch upstream
git checkout main
git merge --ff-only upstream/main
git push origin main
```

2. Faça rebase de cada branch ativa em cima de `upstream/main` (resolve conflitos uma feature por vez e mantém os Draft PRs atualizados):

```sh
git checkout feat/side-by-side-preview
git rebase upstream/main
git push --force-with-lease origin feat/side-by-side-preview

git checkout feat/multi-root-workspaces
git rebase upstream/main
git push --force-with-lease origin feat/multi-root-workspaces

git checkout fix/linux-glibc-ceiling-override
git rebase upstream/main
git push --force-with-lease origin fix/linux-glibc-ceiling-override

git checkout fork/workflow-guide
git rebase upstream/main
git push --force-with-lease origin fork/workflow-guide
```

3. Reconstrua a `pster-main` limpa a partir de `upstream/main` re-mergeando todas as branches ativas:

```sh
git checkout -B pster-main upstream/main
git merge --no-ff fork/workflow-guide
git merge --no-ff feat/side-by-side-preview
git merge --no-ff feat/multi-root-workspaces
git merge --no-ff fix/linux-glibc-ceiling-override
git push --force-with-lease origin pster-main
```

> `git config rerere.enabled true` já está ativado neste clone: se duas branches suas derem conflito no merge, você resolve uma vez e o Git reaplica a mesma resolução nas próximas reconstruções.

---

## 3. Enviar uma feature pronta para o `pingdotgg/t3code`

Quando a feature for pedida por um maintainer (ou você entrar em `.github/VOUCHED.td`):

1. Confirme que a branch está rebaseada em cima de `upstream/main` e com `vp run check:changed` passando.
2. Abra o PR de `J-Pster:<branch>` para `pingdotgg:main` copiando título e descrição do Draft PR do seu fork (lembre de manter o modelo/harness no final, aceito pelo `CONTRIBUTING.md`, como Gemini 4 Neon).
3. Quando o PR for aceito no `upstream`, feche o Draft PR do seu fork, apague a branch e remova ela da lista acima no próximo sync.

---

## Como gerar e instalar um build preview lado a lado (Linux)

Com `libsecret-1-dev` instalado no sistema (`sudo apt-get install libsecret-1-dev`):

```sh
T3CODE_LINUX_GLIBC_CEILING=2.42 node scripts/build-desktop-artifact.ts \
  --platform linux --target AppImage --arch x64 \
  --build-version 0.1.16-preview.20261213.1
```

Para instalar ou atualizar o app permanentemente no menu do sistema (`.deb` `t3code-preview`):

```sh
sudo apt-get install -y release/T3-Code-0.1.16-preview.20261213.1-amd64.deb
```

O build gerado usa `com.t3tools.t3code.preview`, perfil `~/.config/t3code-preview`, dados em `~/.t3-preview/userdata`, esquema `t3code-preview://` e entrada `.desktop` `com.t3tools.T3Code.Preview.desktop`, rodando lado a lado com o T3 Code de produção sem pedir para fechar a instância estável.
