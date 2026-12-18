import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as CollabClientService from "./CollabClientService.ts";
import * as CollabHostService from "./CollabHostService.ts";

function makeInMemorySecretStoreLayer() {
  const map = new Map<string, Uint8Array>();
  return Layer.succeed(ServerSecretStore.ServerSecretStore, {
    get: (key) => Effect.sync(() => Option.fromNullishOr(map.get(key))),
    set: (key, value) =>
      Effect.sync(() => {
        map.set(key, value);
      }),
    create: (key, value) =>
      Effect.sync(() => {
        if (map.has(key)) return false;
        map.set(key, value);
        return true;
      }),
    getOrCreateRandom: (key, byteLength) =>
      Effect.sync(() => {
        const existing = map.get(key);
        if (existing) return existing;
        const fresh = new Uint8Array(byteLength);
        map.set(key, fresh);
        return fresh;
      }),
    remove: (key) =>
      Effect.sync(() => {
        map.delete(key);
      }),
  });
}

describe("CollabHostService + CollabClientService E2E", () => {
  it.effect(
    "starts local server, bootstraps Admin, generates invite, and records server logs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-collab-host-e2e-" });
          const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-collab-host-" });
          const secretLayer = makeInMemorySecretStoreLayer();
          const testLayer = Layer.mergeAll(
            CollabHostService.CollabHostService.layer,
            CollabClientService.CollabClientServiceLive,
          ).pipe(Layer.provide(Layer.merge(configLayer, secretLayer)));

          yield* Effect.gen(function* () {
            const host = yield* CollabHostService.CollabHostService;
            const client = yield* CollabClientService.CollabClientService;

            const started = yield* host.start({
              host: "127.0.0.1",
              port: 14773,
              exposure: "local",
              autoStart: false,
            });
            expect(started.running).toBe(true);
            expect(started.bootstrapToken).toBeTruthy();
            expect(started.logs.length).toBeGreaterThan(0);

            const connected = yield* client.connect({
              serverUrl: started.localUrl,
              displayName: "AdminUser",
              token: started.bootstrapToken!,
              mode: "bootstrap",
            });
            expect(connected.connected).toBe(true);
            expect(connected.role).toBe("admin");

            const invite = yield* client.createInvite({ label: "Laptop" });
            expect(invite.inviteUri).toContain("harpia-collab://invite?");
            expect(invite.inviteUri).toContain(encodeURIComponent(invite.token));

            const members = yield* client.listMembers();
            expect(members.length).toBe(1);
            expect(members[0]?.displayName).toBe("AdminUser");

            const invites = yield* client.listInvites();
            expect(invites.length).toBe(1);
            expect(invites[0]?.label).toBe("Laptop");

            const afterStatus = yield* host.getStatus();
            expect(afterStatus.logs.some((line) => line.includes("/v1/admin/invites"))).toBe(true);

            // Auto-reauth on 401: corrupt stored sessionToken and verify listMembers refreshes it via PQC challenge
            const secretStore = yield* ServerSecretStore.ServerSecretStore;
            const rawStateOpt = yield* secretStore.get("harpia.collab.connection.v1");
            expect(Option.isSome(rawStateOpt)).toBe(true);
            if (Option.isSome(rawStateOpt)) {
              const parsed = JSON.parse(Buffer.from(rawStateOpt.value).toString("utf8")) as {
                sessionToken: string;
              };
              parsed.sessionToken = "expired-invalid-token";
              yield* secretStore.set(
                "harpia.collab.connection.v1",
                Buffer.from(JSON.stringify(parsed), "utf8"),
              );
            }
            const refreshedMembers = yield* client.listMembers();
            expect(refreshedMembers.length).toBe(1);

            // Export portable Backup Key, wipe local connection state, and restore Admin identity via PQC challenge
            const exported = yield* client.exportBackupKey();
            expect(exported.backupKey.startsWith("hcb_backup_v1_")).toBe(true);
            expect(exported.role).toBe("admin");

            const disconnected = yield* client.disconnect();
            expect(disconnected.connected).toBe(false);

            const restored = yield* client.restoreBackupKey({
              backupKey: `# comment header\n${exported.backupKey}\n`,
            });
            expect(restored.connected).toBe(true);
            expect(restored.role).toBe("admin");
            expect(restored.userId).toBe(exported.userId);
            expect((yield* client.listMembers()).length).toBe(1);

            // Path traversal rejection in publishRevision
            const thread = yield* client.createThread({ title: "Security Check" });
            const traversalExit = yield* Effect.exit(
              client.publishRevision({
                threadId: thread.threadId,
                domain: "ui",
                title: "Bad",
                manifestAttachmentId: "../../etc/passwd",
              }),
            );
            expect(traversalExit._tag).toBe("Failure");

            const stopped = yield* host.stop();
            expect(stopped.running).toBe(false);
          }).pipe(Effect.provide(Layer.merge(testLayer, secretLayer)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
