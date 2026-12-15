/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, harpia/no-global-process-runtime -- Interactive CLI setup wizard for self-hosting Harpia Collab Server. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadlinePromises from "node:readline/promises";

import { CollabSqliteStore } from "./store.ts";

function defaultServiceMode(): "systemd" | "launchd" | "docker" {
  const plat = NodeOS.platform();
  if (plat === "linux") return "systemd";
  if (plat === "darwin") return "launchd";
  return "docker";
}

function detectTailscaleIpSync(): string | null {
  try {
    const out = NodeChildProcess.execFileSync("tailscale", ["ip", "-4"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out.trim().split(/\s+/)[0];
    return first && /^\d+\.\d+\.\d+\.\d+$/.test(first) ? first : null;
  } catch {
    return null;
  }
}

export async function runCollabSetupWizard(): Promise<void> {
  const rl = NodeReadlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = async (label: string, fallback: string): Promise<string> => {
    const answer = (await rl.question(`${label} [${fallback}]: `)).trim();
    return answer || fallback;
  };

  try {
    console.log("");
    console.log("Harpia Collab Server: Self-Host Setup Wizard");
    console.log("Zero-Knowledge Post-Quantum Relay (X25519+ML-KEM-768 / Ed25519+ML-DSA-65)");
    console.log("");

    const host = await ask("Bind IP / Host", "0.0.0.0");
    const portStr = await ask("Port", "4773");
    const port = Number.isInteger(Number(portStr)) && Number(portStr) > 0 ? Number(portStr) : 4773;
    const defaultDb = NodePath.join(NodeOS.homedir(), ".harpia-collab", "collab.sqlite");
    const dbPath = await ask("SQLite database path", defaultDb);
    const modeDefault = defaultServiceMode();
    const serviceMode = (
      await ask("Auto-restart & boot service (systemd / launchd / docker)", modeDefault)
    ).toLowerCase();

    const store = new CollabSqliteStore(dbPath);
    const bootstrap = store.ensureBootstrapToken(undefined, { forceRotateIfNoUsers: true });
    store.close();

    const binPath = NodePath.resolve(process.argv[1] ?? "apps/collab-server/src/bin.ts");
    const nodePath = process.execPath;

    if (serviceMode === "systemd") {
      const unitDir = NodePath.join(NodeOS.homedir(), ".config", "systemd", "user");
      NodeFS.mkdirSync(unitDir, { recursive: true });
      const unitPath = NodePath.join(unitDir, "harpia-collab.service");
      const unit = [
        "[Unit]",
        "Description=Harpia Collab Server (Zero-Knowledge PQC Relay)",
        "After=network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        `ExecStart="${nodePath}" "${binPath}" --host "${host}" --port ${port} --db "${dbPath}"`,
        "Restart=always",
        "RestartSec=3",
        "Environment=NODE_ENV=production",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n");
      NodeFS.writeFileSync(unitPath, unit, "utf8");
      console.log(`\nWrote systemd user service: ${unitPath}`);

      const installNow = await ask("Enable and start systemd service now? (y/n)", "y");
      if (installNow.toLowerCase().startsWith("y")) {
        NodeChildProcess.execFileSync("systemctl", ["--user", "daemon-reload"], {
          stdio: "inherit",
        });
        NodeChildProcess.execFileSync("systemctl", ["--user", "enable", "--now", "harpia-collab"], {
          stdio: "inherit",
        });
        try {
          NodeChildProcess.execFileSync("loginctl", ["enable-linger", NodeOS.userInfo().username], {
            stdio: "ignore",
          });
        } catch {
          console.log(
            "Note: run `sudo loginctl enable-linger $USER` so the service starts at boot before login.",
          );
        }
        console.log("Service active! Check status with: systemctl --user status harpia-collab");
      }
    } else if (serviceMode === "launchd") {
      const agentsDir = NodePath.join(NodeOS.homedir(), "Library", "LaunchAgents");
      NodeFS.mkdirSync(agentsDir, { recursive: true });
      const plistPath = NodePath.join(agentsDir, "dev.getharpia.collab.plist");
      const logPath = NodePath.join(NodeOS.homedir(), ".harpia-collab", "collab.log");
      const xmlEsc = (s: string) =>
        s
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;");
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.getharpia.collab</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEsc(nodePath)}</string>
    <string>${xmlEsc(binPath)}</string>
    <string>--host</string><string>${xmlEsc(host)}</string>
    <string>--port</string><string>${port}</string>
    <string>--db</string><string>${xmlEsc(dbPath)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEsc(logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(logPath)}</string>
</dict>
</plist>
`;
      NodeFS.writeFileSync(plistPath, plist, "utf8");
      console.log(`\nWrote launchd plist: ${plistPath}`);
      console.log(`Load & start with: launchctl load -w ${plistPath}`);
    } else {
      const composePath = NodePath.resolve("docker-compose.collab.yml");
      const compose = [
        "services:",
        "  harpia-collab:",
        "    build:",
        "      context: .",
        "      dockerfile: apps/collab-server/Dockerfile",
        "    restart: unless-stopped",
        "    ports:",
        `      - "${host === "0.0.0.0" ? "" : `${host}:`}${port}:4773"`,
        "    environment:",
        "      HARPIA_COLLAB_HOST: 0.0.0.0",
        "      HARPIA_COLLAB_PORT: 4773",
        "      HARPIA_COLLAB_DB: /data/collab.sqlite",
        ...(bootstrap.token ? [`      HARPIA_COLLAB_BOOTSTRAP_TOKEN: "${bootstrap.token}"`] : []),
        "    volumes:",
        "      - harpia-collab-data:/data",
        "",
        "volumes:",
        "  harpia-collab-data:",
        "",
      ].join("\n");
      NodeFS.writeFileSync(composePath, compose, "utf8");
      console.log(`\nWrote Docker Compose file: ${composePath}`);
      console.log("Start with: docker compose -f docker-compose.collab.yml up -d --build");
    }

    const tsIp = detectTailscaleIpSync();
    console.log("");
    console.log("Connection details:");
    console.log(`  Local URL:     http://127.0.0.1:${port}`);
    if (tsIp) {
      console.log(`  Tailscale URL: http://${tsIp}:${port}`);
    }
    if (bootstrap.token) {
      console.log("");
      console.log("First-time Admin Bootstrap Token (paste in Harpia -> Settings -> Collab):");
      console.log(`  ${bootstrap.token}`);
    }
    console.log("");
  } finally {
    rl.close();
  }
}
