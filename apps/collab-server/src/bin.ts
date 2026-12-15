#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone Harpia Collab Server CLI entry point.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { startCollabServer } from "./server.ts";
import { runCollabSetupWizard } from "./setup.ts";

function parseArgs(argv: ReadonlyArray<string>): {
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  readonly bootstrapToken?: string;
} {
  let host = process.env.HARPIA_COLLAB_HOST ?? "0.0.0.0";
  let port = Number(process.env.HARPIA_COLLAB_PORT ?? 4773);
  let dbPath =
    process.env.HARPIA_COLLAB_DB ??
    NodePath.join(NodeOS.homedir(), ".harpia-collab", "collab.sqlite");
  let bootstrapToken = process.env.HARPIA_COLLAB_BOOTSTRAP_TOKEN;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--host" && next) {
      host = next;
      i += 1;
    } else if (arg === "--port" && next) {
      port = Number(next);
      i += 1;
    } else if (arg === "--db" && next) {
      dbPath = next;
      i += 1;
    } else if (arg === "--bootstrap-token" && next) {
      bootstrapToken = next;
      i += 1;
    }
  }
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 4773,
    dbPath,
    ...(bootstrapToken ? { bootstrapToken } : {}),
  };
}

const cliArgs = process.argv.slice(2);
if (cliArgs[0] === "setup") {
  await runCollabSetupWizard();
  process.exit(0);
}

const config = parseArgs(cliArgs);
const running = await startCollabServer(config);

console.log(`Harpia Collab Server listening on ${running.url}`);
console.log(`SQLite database: ${config.dbPath}`);
if (running.bootstrapToken) {
  console.log("");
  console.log("First-time Admin Bootstrap Token (paste in Harpia -> Settings -> Collab):");
  console.log(`  ${running.bootstrapToken}`);
  console.log("");
}

const shutdown = () => {
  void running.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
