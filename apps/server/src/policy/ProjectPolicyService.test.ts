import { PolicyApprovalId, PolicyRuleId } from "@harpia/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  DEFAULT_PEER_GUARD_CONFIG,
  evaluateProjectPolicy,
  matchesPolicyPattern,
} from "./ProjectPolicyEngine.ts";
import * as ProjectPolicyService from "./ProjectPolicyService.ts";

const makeTestLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "t3-policy-test-" });
  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(configLayer),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
  const policyLayer = ProjectPolicyService.layer.pipe(
    Layer.provide(secretStoreLayer),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
  return Layer.mergeAll(
    configLayer,
    secretStoreLayer,
    policyLayer,
    NodeCrypto.layerSecureRandom,
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

describe("ProjectPolicyEngine", () => {
  it("matches glob wildcards, prefix boundaries, and contains expressions safely", () => {
    expect(matchesPolicyPattern("*.env", ".env")).toBe(true);
    expect(matchesPolicyPattern("*.env", "apps/server/.env")).toBe(true);
    expect(matchesPolicyPattern("git push --force*", "git push --force origin main")).toBe(true);
    expect(matchesPolicyPattern("src/secrets", "src/secrets/key.json")).toBe(true);
    expect(matchesPolicyPattern("src/secrets", "src/secrets-backup/key.json")).toBe(false);
    expect(matchesPolicyPattern("contains:--no-verify", "git commit --no-verify -m x")).toBe(true);
    expect(matchesPolicyPattern("a?c", "abc")).toBe(true);
    expect(matchesPolicyPattern("a?c", "abbc")).toBe(false);

    // Pathological wildcard must complete in linear time without backtracking blowup.
    const pathologicalPattern = `${"*a".repeat(40)}b`;
    const pathologicalInput = "a".repeat(400);
    expect(matchesPolicyPattern(pathologicalPattern, pathologicalInput)).toBe(false);
  });

  it("enforces Critical Settings Guard for non-user actors while allowing explicit user actions", () => {
    const agentResult = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "critical_setting",
        target: "vault.autoLockSeconds",
        actor: "agent",
      },
    });
    expect(agentResult.decision).toBe("ask");
    expect(agentResult.matchedRuleId).toBe("builtin:critical-setting");

    const userResult = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "critical_setting",
        target: "vault.autoLockSeconds",
        actor: "user",
      },
    });
    expect(userResult.decision).toBe("allow");
  });

  it("enforces Peer Guard privilege escalation, destructive git, and remote peer checks", () => {
    const escalation = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_delegation",
        target: "Run database cleanup",
        actor: "peer",
        callerRuntimeMode: "approval-required",
        requestedRuntimeMode: "full-access",
      },
    });
    expect(escalation.decision).toBe("deny");
    expect(escalation.matchedRuleId).toBe("builtin:peer-privilege-escalation");

    const destructiveGit = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_delegation",
        target: "Push release",
        detail: "Please run git push --force origin main",
        actor: "peer",
        callerRuntimeMode: "full-access",
        requestedRuntimeMode: "full-access",
      },
    });
    expect(destructiveGit.decision).toBe("deny");
    expect(destructiveGit.matchedRuleId).toBe("builtin:peer-destructive-git");

    const nonContiguousForcePush = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_delegation",
        target: "Push branch",
        detail: "git push origin main -f",
        actor: "peer",
        callerRuntimeMode: "full-access",
        requestedRuntimeMode: "full-access",
      },
    });
    expect(nonContiguousForcePush.decision).toBe("deny");
    expect(nonContiguousForcePush.matchedRuleId).toBe("builtin:peer-destructive-git");

    const refspecForcePush = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_delegation",
        target: "Push refspec",
        detail: "git push origin +main",
        actor: "peer",
        callerRuntimeMode: "full-access",
        requestedRuntimeMode: "full-access",
      },
    });
    expect(refspecForcePush.decision).toBe("deny");
    expect(refspecForcePush.matchedRuleId).toBe("builtin:peer-destructive-git");

    const safeBranchDelete = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_delegation",
        target: "Cleanup merged branch",
        detail: "git branch -d feat/cleanup",
        actor: "peer",
        callerRuntimeMode: "full-access",
        requestedRuntimeMode: "full-access",
      },
    });
    expect(safeBranchDelete.decision).toBe("allow");

    const remotePeer = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_delegation",
        target: "vps: run tests",
        actor: "peer",
        callerRuntimeMode: "full-access",
        requestedRuntimeMode: "full-access",
        isRemotePeer: true,
      },
    });
    expect(remotePeer.decision).toBe("ask");
    expect(remotePeer.matchedRuleId).toBe("builtin:peer-remote-approval");
  });

  it("evaluates peer_message with default allow and honors explicit deny, ask, and allow rules", () => {
    const now = "2026-12-16T00:00:00.000Z";
    const defaultRemote = evaluateProjectPolicy({
      rules: [],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_message",
        target: "project-b",
        projectId: "project-b",
        actor: "agent",
        isRemotePeer: true,
      },
    });
    expect(defaultRemote.decision).toBe("allow");
    expect(defaultRemote.matchedRuleId).toBeNull();

    const denyRule = {
      id: PolicyRuleId.make("r-peer-msg-deny"),
      name: "Block cross-project peer messages",
      scope: "project" as const,
      scopeKey: "project-b",
      actionKind: "peer_message" as const,
      pattern: "*",
      decision: "deny" as const,
      enabled: true,
      priority: 100,
      createdAt: now,
      updatedAt: now,
    };
    const denied = evaluateProjectPolicy({
      rules: [denyRule],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_message",
        target: "project-b",
        projectId: "project-b",
        actor: "agent",
      },
    });
    expect(denied.decision).toBe("deny");
    expect(denied.matchedRuleId).toBe("r-peer-msg-deny");

    const askRule = {
      ...denyRule,
      id: PolicyRuleId.make("r-peer-msg-ask"),
      decision: "ask" as const,
    };
    const asked = evaluateProjectPolicy({
      rules: [askRule],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_message",
        target: "project-b",
        projectId: "project-b",
        actor: "agent",
      },
    });
    expect(asked.decision).toBe("ask");
    expect(asked.matchedRuleId).toBe("r-peer-msg-ask");

    const allowRule = {
      ...denyRule,
      id: PolicyRuleId.make("r-peer-msg-allow"),
      decision: "allow" as const,
    };
    const allowed = evaluateProjectPolicy({
      rules: [allowRule],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "peer_message",
        target: "project-b",
        projectId: "project-b",
        actor: "agent",
      },
    });
    expect(allowed.decision).toBe("allow");
    expect(allowed.matchedRuleId).toBe("r-peer-msg-allow");
  });

  it("applies rule precedence: higher priority, then project scope, then deny > ask > allow", () => {
    const now = "2026-12-13T00:00:00.000Z";
    const globalAllow = {
      id: PolicyRuleId.make("r-global-allow"),
      name: "Allow shell",
      scope: "global" as const,
      scopeKey: null,
      actionKind: "shell_exec" as const,
      pattern: "npm *",
      decision: "allow" as const,
      enabled: true,
      priority: 100,
      createdAt: now,
      updatedAt: now,
    };
    const projectAsk = {
      id: PolicyRuleId.make("r-proj-ask"),
      name: "Ask npm publish",
      scope: "project" as const,
      scopeKey: "proj-1",
      actionKind: "shell_exec" as const,
      pattern: "npm publish*",
      decision: "ask" as const,
      enabled: true,
      priority: 100,
      createdAt: now,
      updatedAt: now,
    };
    const highDeny = {
      id: PolicyRuleId.make("r-high-deny"),
      name: "Deny npm publish",
      scope: "global" as const,
      scopeKey: null,
      actionKind: "shell_exec" as const,
      pattern: "npm publish*",
      decision: "deny" as const,
      enabled: true,
      priority: 200,
      createdAt: now,
      updatedAt: now,
    };

    const projectWins = evaluateProjectPolicy({
      rules: [globalAllow, projectAsk],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "shell_exec",
        target: "npm publish --tag latest",
        projectId: "proj-1",
        actor: "agent",
      },
    });
    expect(projectWins.decision).toBe("ask");

    const highPriorityWins = evaluateProjectPolicy({
      rules: [globalAllow, projectAsk, highDeny],
      peerGuard: DEFAULT_PEER_GUARD_CONFIG,
      context: {
        actionKind: "shell_exec",
        target: "npm publish --tag latest",
        projectId: "proj-1",
        actor: "agent",
      },
    });
    expect(highPriorityWins.decision).toBe("deny");
    expect(highPriorityWins.matchedRuleId).toBe("r-high-deny");
  });
});

describe("ProjectPolicyService", () => {
  it.effect(
    "manages rules, peer guard config, single-use approvals, and hard-deny re-validation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-svc-" });

          yield* Effect.gen(function* () {
            const service = yield* ProjectPolicyService.ProjectPolicyService;

            const invalidProjectRule = yield* Effect.exit(
              service.upsertRule({
                name: "Missing project",
                scope: "project",
                scopeKey: null,
                actionKind: "file_write",
                pattern: "*.env",
                decision: "ask",
              }),
            );
            expect(invalidProjectRule._tag).toBe("Failure");

            const afterCreate = yield* service.upsertRule({
              name: "Guard env writes",
              scope: "global",
              scopeKey: null,
              actionKind: "file_write",
              pattern: "*.env",
              decision: "ask",
              priority: 100,
            });
            expect(afterCreate.rules).toHaveLength(1);
            const ruleId = afterCreate.rules[0]!.id;

            const eval1 = yield* service.evaluateAction({
              actionKind: "file_write",
              target: "apps/server/.env",
              actor: "agent",
              queueApprovalOnAsk: true,
            });
            expect(eval1.decision).toBe("ask");
            expect(eval1.approvalId).not.toBeNull();

            const eval2 = yield* service.evaluateAction({
              actionKind: "file_write",
              target: "apps/server/.env",
              actor: "agent",
              queueApprovalOnAsk: true,
            });
            expect(eval2.approvalId).toBe(eval1.approvalId);

            const afterApprove = yield* service.decideApproval({
              id: eval1.approvalId!,
              decision: "approved",
            });
            expect(afterApprove.pendingApprovals).toHaveLength(0);

            const granted = yield* service.evaluateAction({
              actionKind: "file_write",
              target: "apps/server/.env",
              actor: "agent",
              queueApprovalOnAsk: true,
            });
            expect(granted.decision).toBe("allow");
            expect(granted.approvedByGrant).toBe(true);

            const afterConsume = yield* service.evaluateAction({
              actionKind: "file_write",
              target: "apps/server/.env",
              actor: "agent",
              queueApprovalOnAsk: true,
            });
            expect(afterConsume.decision).toBe("ask");
            expect(afterConsume.approvedByGrant).toBe(false);
            expect(afterConsume.approvalId).not.toBe(eval1.approvalId);

            // Re-validation invariant: hard `deny` must block even with an active approval grant.
            yield* service.decideApproval({
              id: afterConsume.approvalId!,
              decision: "approved",
            });
            yield* service.upsertRule({
              id: ruleId,
              name: "Hard block env writes",
              scope: "global",
              scopeKey: null,
              actionKind: "file_write",
              pattern: "*.env",
              decision: "deny",
              priority: 100,
            });
            const revalidated = yield* service.evaluateAction({
              actionKind: "file_write",
              target: "apps/server/.env",
              actor: "agent",
              queueApprovalOnAsk: true,
            });
            expect(revalidated.decision).toBe("deny");
            expect(revalidated.approvedByGrant).toBe(false);

            const updatedPeerGuard = yield* service.updatePeerGuard({
              requireApprovalForRemotePeer: false,
              protectedSettingPrefixes: ["policy.", "vault.", "policy."],
            });
            expect(updatedPeerGuard.peerGuard.requireApprovalForRemotePeer).toBe(false);
            expect(updatedPeerGuard.peerGuard.protectedSettingPrefixes).toEqual([
              "policy.",
              "vault.",
            ]);

            const afterDelete = yield* service.deleteRule({ id: ruleId });
            expect(afterDelete.rules).toHaveLength(0);

            const missingApproval = yield* Effect.exit(
              service.decideApproval({
                id: PolicyApprovalId.make("appr-missing"),
                decision: "denied",
              }),
            );
            expect(missingApproval._tag).toBe("Failure");
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("expires stale pending approvals past TTL", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-ttl-" });

        yield* Effect.gen(function* () {
          const service = yield* ProjectPolicyService.ProjectPolicyService;
          yield* service.upsertRule({
            name: "Ask deploys",
            scope: "global",
            scopeKey: null,
            actionKind: "shell_exec",
            pattern: "deploy*",
            decision: "ask",
          });

          const pending = yield* service.evaluateAction({
            actionKind: "shell_exec",
            target: "deploy prod",
            actor: "agent",
            queueApprovalOnAsk: true,
          });
          expect(pending.approvalId).not.toBeNull();

          yield* TestClock.adjust("16 minutes");
          const snapshot = yield* service.getSnapshot();
          expect(snapshot.pendingApprovals).toHaveLength(0);
          expect(snapshot.recentApprovals[0]?.status).toBe("expired");
        }).pipe(Effect.provide(makeTestLayer(tempDir)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect(
    "checks and installs T3 pre-push guard hooks safely, respecting foreign hooks and worktrees",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-hooks-" });
          const plainDir = path.join(tempDir, "plain");
          const repoDir = path.join(tempDir, "repo");
          const worktreeDir = path.join(tempDir, "wt");
          const bogusWtDir = path.join(tempDir, "bogus-wt");
          const wtGitDir = path.join(repoDir, ".git", "worktrees", "wt");

          yield* fs.makeDirectory(plainDir, { recursive: true });
          yield* fs.makeDirectory(path.join(repoDir, ".git", "hooks"), { recursive: true });
          yield* fs.writeFileString(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
          yield* fs.makeDirectory(wtGitDir, { recursive: true });
          yield* fs.writeFileString(path.join(wtGitDir, "HEAD"), "ref: refs/heads/feat\n");
          yield* fs.makeDirectory(worktreeDir, { recursive: true });
          yield* fs.writeFileString(path.join(wtGitDir, "commondir"), "../..\n");
          yield* fs.writeFileString(path.join(worktreeDir, ".git"), `gitdir: ${wtGitDir}\n`);
          yield* fs.makeDirectory(bogusWtDir, { recursive: true });
          yield* fs.writeFileString(path.join(bogusWtDir, ".git"), `gitdir: ${plainDir}\n`);

          yield* Effect.gen(function* () {
            const service = yield* ProjectPolicyService.ProjectPolicyService;

            const plainStatus = yield* service.checkGuardHook({ repoPath: plainDir });
            expect(plainStatus.isGitRepo).toBe(false);

            const initialStatus = yield* service.checkGuardHook({ repoPath: repoDir });
            expect(initialStatus.isGitRepo).toBe(true);
            expect(initialStatus.installed).toBe(false);

            const hookPath = path.join(repoDir, ".git", "hooks", "pre-push");
            yield* fs.writeFileString(hookPath, "#!/bin/sh\necho custom\n");

            const foreignStatus = yield* service.checkGuardHook({ repoPath: repoDir });
            expect(foreignStatus.installed).toBe(true);
            expect(foreignStatus.managedByT3).toBe(false);

            const conflictExit = yield* Effect.exit(
              service.installGuardHook({ repoPath: repoDir, force: false }),
            );
            expect(conflictExit._tag).toBe("Failure");
            expect(yield* fs.readFileString(hookPath)).toContain("echo custom");

            const installed = yield* service.installGuardHook({ repoPath: repoDir, force: true });
            expect(installed.managedByT3).toBe(true);
            expect(installed.upToDate).toBe(true);
            expect(yield* fs.readFileString(hookPath)).toContain(
              ProjectPolicyService.T3_POLICY_GUARD_HOOK_MARKER,
            );

            const wtStatus = yield* service.checkGuardHook({ repoPath: worktreeDir });
            expect(wtStatus.isGitRepo).toBe(true);
            expect(wtStatus.managedByT3).toBe(true);
            expect(wtStatus.upToDate).toBe(true);

            // Crafted `.git` pointer targeting a non-git directory without HEAD must be refused.
            const bogusStatus = yield* service.checkGuardHook({ repoPath: bogusWtDir });
            expect(bogusStatus.isGitRepo).toBe(false);
            const bogusInstall = yield* Effect.exit(
              service.installGuardHook({ repoPath: bogusWtDir, force: true }),
            );
            expect(bogusInstall._tag).toBe("Failure");
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("signs policy state with PQC hybrid signature and fails closed on disk tampering", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-pqc-" });
        const layer = makeTestLayer(tempDir);
        yield* Effect.gen(function* () {
          const service = yield* ProjectPolicyService.ProjectPolicyService;
          const secretStore = yield* ServerSecretStore.ServerSecretStore;

          const snap = yield* service.upsertRule({
            name: "Block force push",
            scope: "global",
            scopeKey: null,
            actionKind: "git_mutation",
            pattern: "git push --force*",
            decision: "deny",
            priority: 100,
          });
          expect(snap.integrity?.signed).toBe(true);
          expect(snap.integrity?.valid).toBe(true);
          expect(snap.integrity?.signingAlg).toBe("ed25519+ml-dsa-65");

          // Tamper with stored policy on disk (flip decision deny -> allow without re-signing)
          const raw = yield* secretStore.get("project-policy-v1");
          if (raw._tag === "None") throw new Error("Expected stored policy");
          const envelope = JSON.parse(new TextDecoder().decode(raw.value)) as {
            payload: string;
          };
          envelope.payload = envelope.payload.replace('"decision":"deny"', '"decision":"allow"');
          yield* secretStore.set(
            "project-policy-v1",
            new TextEncoder().encode(JSON.stringify(envelope)),
          );

          const tamperedSnap = yield* service.getSnapshot();
          expect(tamperedSnap.integrity?.valid).toBe(false);
          expect(tamperedSnap.integrity?.tamperedReason).toContain("signature verification failed");

          // Fail-closed: evaluation must deny any action when tampered
          const evalResult = yield* service.evaluateAction({
            actionKind: "file_write",
            target: "README.md",
            actor: "agent",
          });
          expect(evalResult.decision).toBe("deny");
          expect(evalResult.matchedRuleName).toBe("Integrity Guard");

          // Fail-closed: mutations must refuse to overwrite/re-seal tampered state
          const mutateExit = yield* Effect.exit(
            service.upsertRule({
              name: "Should fail while tampered",
              scope: "global",
              scopeKey: null,
              actionKind: "file_write",
              pattern: "*",
              decision: "allow",
              priority: 10,
            }),
          );
          expect(mutateExit._tag).toBe("Failure");

          // Downgrade attack: stripping SignedPolicyEnvelope to raw unsigned JSON must also fail closed
          const unsignedPayload = JSON.stringify({
            version: 1,
            rules: [],
            peerGuard: {
              enabled: false,
              blockPrivilegeEscalation: false,
              blockDestructiveGitDelegation: false,
              requireApprovalForRemotePeer: false,
              protectedSettingPrefixes: ["policy."],
            },
            approvals: [],
            audit: [],
          });
          yield* secretStore.set("project-policy-v1", new TextEncoder().encode(unsignedPayload));
          const unsignedEval = yield* service.evaluateAction({
            actionKind: "file_write",
            target: "README.md",
            actor: "agent",
          });
          expect(unsignedEval.decision).toBe("deny");
          expect(unsignedEval.matchedRuleName).toBe("Integrity Guard");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});
