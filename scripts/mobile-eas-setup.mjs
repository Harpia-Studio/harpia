#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const ENV_LOCAL_PATH = NodePath.join(REPO_ROOT, ".env.local");

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = NodeReadline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput;
    rl._writeToOutput = function (str) {
      if (rl.stdoutMuted) {
        if (str.includes("\n") || str.includes("\r")) {
          origWrite.call(this, "\n");
        }
        return;
      }
      origWrite.call(this, str);
    };
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
    rl.stdoutMuted = true;
  });
}

function upsertEnvLocal(filePath, key, value) {
  const existing = NodeFS.existsSync(filePath) ? NodeFS.readFileSync(filePath, "utf8") : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  let updated = false;
  const nextLines = lines.map((line) => {
    if (line.startsWith(`${key}=`)) {
      updated = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!updated) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== "") {
      nextLines.push("");
    }
    nextLines.push(`${key}=${value}`);
  }
  const content = `${nextLines.join("\n").replace(/\n+$/, "")}\n`;
  NodeFS.writeFileSync(filePath, content, { mode: 0o600 });
  NodeFS.chmodSync(filePath, 0o600);
}

async function main() {
  const token =
    process.env.EXPO_TOKEN?.trim() || (await promptHidden("Cole seu EXPO_TOKEN (oculto): "));
  if (!token) {
    console.error("Erro: nenhum token informado.");
    process.exit(1);
  }

  console.log("\nValidando token com `eas whoami` (sem alterar o login global)...");
  const check = NodeChildProcess.spawnSync("eas", ["whoami"], {
    env: { ...process.env, EXPO_TOKEN: token },
    encoding: "utf8",
  });

  if (check.status !== 0) {
    console.error("Falha ao validar o EXPO_TOKEN:");
    if (check.stderr?.trim()) console.error(check.stderr.trim());
    if (check.stdout?.trim()) console.error(check.stdout.trim());
    process.exit(check.status ?? 1);
  }

  upsertEnvLocal(ENV_LOCAL_PATH, "EXPO_TOKEN", token);
  console.log(`\nToken salvo com sucesso em ${ENV_LOCAL_PATH} (permissão 0600, gitignored).`);
  console.log("\nConta autenticada para o Harpia:");
  console.log(check.stdout.trim());
}

await main();
