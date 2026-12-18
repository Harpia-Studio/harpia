import { type EnvironmentId, WS_METHODS } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type { AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";

export function createCollabEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:collab:status",
    tag: WS_METHODS.collabStatus,
    staleTimeMs: 15_000,
  });

  const hostStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:collab:host-status",
    tag: WS_METHODS.collabHostStatus,
    staleTimeMs: 10_000,
  });

  const members = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:collab:members",
    tag: WS_METHODS.collabListMembers,
    staleTimeMs: 30_000,
  });

  const invites = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:collab:invites",
    tag: WS_METHODS.collabListInvites,
    staleTimeMs: 15_000,
  });

  const threads = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:collab:threads",
    tag: WS_METHODS.collabListThreads,
    staleTimeMs: 10_000,
  });

  const threadDetail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:collab:thread-detail",
    tag: WS_METHODS.collabGetThread,
    staleTimeMs: 5_000,
  });

  const realtimeEvent = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(environmentId, subscribe(WS_METHODS.collabSubscribe, {})),
    ),
  );

  const refreshStatus = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
      registry.refresh(threads({ environmentId, input: {} }));
      registry.refresh(members({ environmentId, input: {} }));
      registry.refresh(invites({ environmentId, input: {} }));
    });

  const refreshThread = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: string,
  ) =>
    Effect.sync(() => {
      registry.refresh(threads({ environmentId, input: {} }));
      registry.refresh(threadDetail({ environmentId, input: { threadId } }));
    });

  return {
    status,
    hostStatus,
    members,
    invites,
    threads,
    threadDetail,
    realtimeEvent,
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:connect",
      tag: WS_METHODS.collabConnect,
      onSuccess: ({ environmentId }, registry) => refreshStatus(registry, environmentId),
    }),
    disconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:disconnect",
      tag: WS_METHODS.collabDisconnect,
      onSuccess: ({ environmentId }, registry) => refreshStatus(registry, environmentId),
    }),
    exportBackupKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:export-backup-key",
      tag: WS_METHODS.collabExportBackupKey,
    }),
    restoreBackupKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:restore-backup-key",
      tag: WS_METHODS.collabRestoreBackupKey,
      onSuccess: ({ environmentId }, registry) => refreshStatus(registry, environmentId),
    }),
    createInvite: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:create-invite",
      tag: WS_METHODS.collabCreateInvite,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(invites({ environmentId, input: {} }));
        }),
    }),
    revokeInvite: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:revoke-invite",
      tag: WS_METHODS.collabRevokeInvite,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(invites({ environmentId, input: {} }));
        }),
    }),
    revokeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:revoke-member",
      tag: WS_METHODS.collabRevokeMember,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(members({ environmentId, input: {} }));
        }),
    }),
    createThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:create-thread",
      tag: WS_METHODS.collabCreateThread,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(threads({ environmentId, input: {} }));
        }),
    }),
    addMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:add-member",
      tag: WS_METHODS.collabAddMember,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    publishRevision: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:publish-revision",
      tag: WS_METHODS.collabPublishRevision,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    sendMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:send-message",
      tag: WS_METHODS.collabSendMessage,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    createPin: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:create-pin",
      tag: WS_METHODS.collabCreatePin,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    replyPin: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:reply-pin",
      tag: WS_METHODS.collabReplyPin,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    setPinStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:set-pin-status",
      tag: WS_METHODS.collabSetPinStatus,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    setVerdict: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:set-verdict",
      tag: WS_METHODS.collabSetVerdict,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshThread(registry, environmentId, input.threadId),
    }),
    contextualDb: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:studio:contextual-db",
      tag: WS_METHODS.studioContextualDb,
    }),
    hostStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:host-start",
      tag: WS_METHODS.collabHostStart,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(hostStatus({ environmentId, input: {} }));
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(threads({ environmentId, input: {} }));
          registry.refresh(members({ environmentId, input: {} }));
          registry.refresh(invites({ environmentId, input: {} }));
        }),
    }),
    hostStop: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:collab:host-stop",
      tag: WS_METHODS.collabHostStop,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(hostStatus({ environmentId, input: {} }));
        }),
    }),
  };
}
