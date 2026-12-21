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
import { triggerLiveCleanupSweep } from "../cli/policy.ts";
import * as ServerConfig from "../config.ts";
import {
  DEFAULT_PEER_GUARD_CONFIG,
  evaluateProjectPolicy,
  matchesPolicyPattern,
} from "./ProjectPolicyEngine.ts";
import * as ProjectPolicyService from "./ProjectPolicyService.ts";

const makeTestLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-policy-test-" });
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

    // Legacy persisted PeerGuardConfig lacking worktree prefixes must still enforce them,
    // including flattened nested override paths.
    const legacyPeerGuard = {
      ...DEFAULT_PEER_GUARD_CONFIG,
      protectedSettingPrefixes: ["policy.", "vault."],
    };
    for (const target of [
      "worktreeIsolation",
      "worktreeCleanup",
      "worktreeOnMerge",
      "projectSettingsOverrides.proj-1.worktreeIsolation",
      "storageCleanup.worktreeOnMerge",
    ]) {
      const legacyAgent = evaluateProjectPolicy({
        rules: [],
        peerGuard: legacyPeerGuard,
        context: {
          actionKind: "critical_setting",
          target,
          actor: "agent",
        },
      });
      expect(legacyAgent.decision).toBe("ask");
      expect(legacyAgent.matchedRuleId).toBe("builtin:critical-setting");

      const legacyUser = evaluateProjectPolicy({
        rules: [],
        peerGuard: legacyPeerGuard,
        context: {
          actionKind: "critical_setting",
          target,
          actor: "user",
        },
      });
      expect(legacyUser.decision).toBe("allow");
    }
  });

  it("denies non-user primary checkout mutations while allowing linked worktrees and user actions", () => {
    for (const actionKind of ["file_write", "git_mutation"] as const) {
      const denied = evaluateProjectPolicy({
        rules: [],
        peerGuard: DEFAULT_PEER_GUARD_CONFIG,
        context: {
          actionKind,
          target: actionKind === "file_write" ? "src/app.ts" : "vcsSwitchRef",
          actor: "agent",
          isPrimaryCheckout: true,
          currentBranch: "main",
        },
      });
      expect(denied.decision).toBe("deny");
      expect(denied.matchedRuleId).toBe("builtin:main-checkout-mutation");
      expect(denied.reason).toContain("harpia_worktree_handoff");
      expect(denied.reason).toContain("harpia_worktree_add_repo");
      expect(denied.reason).toContain("harpia_thread_launch");

      const worktreeAllowed = evaluateProjectPolicy({
        rules: [],
        peerGuard: DEFAULT_PEER_GUARD_CONFIG,
        context: {
          actionKind,
          target: actionKind === "file_write" ? "src/app.ts" : "vcsSwitchRef",
          actor: "agent",
          isPrimaryCheckout: false,
          currentBranch: "feat/isolated",
        },
      });
      expect(worktreeAllowed.decision).toBe("allow");

      const userAllowed = evaluateProjectPolicy({
        rules: [],
        peerGuard: DEFAULT_PEER_GUARD_CONFIG,
        context: {
          actionKind,
          target: actionKind === "file_write" ? "src/app.ts" : "vcsSwitchRef",
          actor: "user",
          isPrimaryCheckout: true,
          currentBranch: "main",
        },
      });
      expect(userAllowed.decision).toBe("allow");
    }
  });

  it("denies unmanaged raw git worktree add across shell_exec, git_mutation, and peer_delegation", () => {
    const blockedCommands = [
      "git worktree add ../wt feat/a",
      "git -C /repo worktree add ../wt feat/b",
      "git -c core.autocrlf=false worktree add ../wt feat/c",
    ];
    for (const actionKind of ["shell_exec", "git_mutation", "peer_delegation"] as const) {
      for (const command of blockedCommands) {
        const denied = evaluateProjectPolicy({
          rules: [],
          peerGuard: DEFAULT_PEER_GUARD_CONFIG,
          context: {
            actionKind,
            target: actionKind === "peer_delegation" ? "Create worktree" : command,
            detail: actionKind === "peer_delegation" ? command : undefined,
            actor: actionKind === "peer_delegation" ? "peer" : "agent",
          },
        });
        expect(denied.decision).toBe("deny");
        expect(denied.matchedRuleId).toBe("builtin:unmanaged-worktree-add");
        expect(denied.reason).toContain("harpia_worktree_handoff");
      }

      for (const safeCommand of ["git worktree list", "git status"]) {
        const allowed = evaluateProjectPolicy({
          rules: [],
          peerGuard: DEFAULT_PEER_GUARD_CONFIG,
          context: {
            actionKind,
            target: actionKind === "peer_delegation" ? "Inspect repo" : safeCommand,
            detail: actionKind === "peer_delegation" ? safeCommand : undefined,
            actor: actionKind === "peer_delegation" ? "peer" : "agent",
          },
        });
        expect(allowed.decision).toBe("allow");
      }
    }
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
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-svc-" });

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
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-ttl-" });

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
    "checks and installs Harpia pre-push guard hooks safely, respecting foreign hooks and worktrees",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-hooks-" });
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
            expect(foreignStatus.managedByHarpia).toBe(false);

            // POSIX shell hooks are chained in-place without force, preserving user commands idempotently.
            const chained = yield* service.installGuardHook({ repoPath: repoDir, force: false });
            expect(chained.managedByHarpia).toBe(true);
            expect(chained.upToDate).toBe(true);
            const chainedContent = yield* fs.readFileString(hookPath);
            expect(chainedContent).toContain("echo custom");
            expect(chainedContent).toContain(ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_BEGIN);
            expect(chainedContent).toContain(ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_END);

            const reinstalled = yield* service.installGuardHook({
              repoPath: repoDir,
              force: false,
            });
            expect(reinstalled.managedByHarpia).toBe(true);
            expect(reinstalled.upToDate).toBe(true);
            const reinstalledContent = yield* fs.readFileString(hookPath);
            expect(reinstalledContent).toBe(chainedContent);
            expect(
              reinstalledContent.split(ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_BEGIN),
            ).toHaveLength(2);

            // Non-shell and binary foreign hooks fail with hook_conflict unless force=true.
            const preCommitPath = path.join(repoDir, ".git", "hooks", "pre-commit");
            yield* fs.writeFileString(preCommitPath, "#!/usr/bin/env python3\nprint('custom')\n");
            const nonShellError = yield* service
              .installGuardHook({ repoPath: repoDir, force: false })
              .pipe(Effect.flip);
            expect(nonShellError.code).toBe("hook_conflict");
            expect(yield* fs.readFileString(preCommitPath)).toContain("print('custom')");

            const postMergePath = path.join(repoDir, ".git", "hooks", "post-merge");
            yield* fs.writeFile(
              postMergePath,
              new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]),
            );
            const binaryError = yield* service
              .installGuardHook({ repoPath: repoDir, force: false, hooks: ["post-merge"] })
              .pipe(Effect.flip);
            expect(binaryError.code).toBe("hook_conflict");

            const installed = yield* service.installGuardHook({ repoPath: repoDir, force: true });
            expect(installed.managedByHarpia).toBe(true);
            expect(installed.upToDate).toBe(true);
            expect(yield* fs.readFileString(hookPath)).toContain(
              ProjectPolicyService.HARPIA_POLICY_GUARD_HOOK_MARKER,
            );
            expect(yield* fs.readFileString(preCommitPath)).toContain(
              ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_BEGIN,
            );
            expect(yield* fs.readFileString(postMergePath)).toContain(
              ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_BEGIN,
            );

            const wtStatus = yield* service.checkGuardHook({ repoPath: worktreeDir });
            expect(wtStatus.isGitRepo).toBe(true);
            expect(wtStatus.managedByHarpia).toBe(true);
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

  it.effect(
    "resolves relative and absolute core.hooksPath and updates delimited blocks idempotently",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-hookspath-" });
          const relRepo = path.join(tempDir, "rel-repo");
          const absRepo = path.join(tempDir, "abs-repo");
          const absHooksDir = path.join(tempDir, "shared-hooks");

          yield* fs.makeDirectory(path.join(relRepo, ".git"), { recursive: true });
          yield* fs.writeFileString(path.join(relRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
          yield* fs.writeFileString(
            path.join(relRepo, ".git", "config"),
            "[core]\n\thooksPath = .githooks\n",
          );

          yield* fs.makeDirectory(path.join(absRepo, ".git"), { recursive: true });
          yield* fs.writeFileString(path.join(absRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
          yield* fs.writeFileString(
            path.join(absRepo, ".git", "config"),
            `[core]\n\thooksPath = "${absHooksDir}"\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* ProjectPolicyService.ProjectPolicyService;

            const relInstalled = yield* service.installGuardHook({ repoPath: relRepo });
            expect(relInstalled.managedByHarpia).toBe(true);
            expect(relInstalled.upToDate).toBe(true);
            expect(relInstalled.hooks?.["pre-commit"]?.hookPath).toBe(
              path.join(relRepo, ".githooks", "pre-commit"),
            );
            expect(yield* fs.exists(path.join(relRepo, ".githooks", "pre-commit"))).toBe(true);

            // Replace block body with stale text and verify reinstall updates only the delimited block.
            const relPreCommit = path.join(relRepo, ".githooks", "pre-commit");
            yield* fs.writeFileString(
              relPreCommit,
              [
                "#!/bin/sh",
                ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_BEGIN,
                "# stale block",
                ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_END,
                "echo trailing-custom",
                "",
              ].join("\n"),
            );
            const staleStatus = yield* service.checkGuardHook({ repoPath: relRepo });
            expect(staleStatus.hooks?.["pre-commit"]?.managedByHarpia).toBe(true);
            expect(staleStatus.hooks?.["pre-commit"]?.upToDate).toBe(false);

            const refreshed = yield* service.installGuardHook({ repoPath: relRepo, force: false });
            expect(refreshed.hooks?.["pre-commit"]?.upToDate).toBe(true);
            const refreshedContent = yield* fs.readFileString(relPreCommit);
            expect(refreshedContent).toContain("echo trailing-custom");
            expect(refreshedContent).not.toContain("# stale block");
            expect(
              refreshedContent.split(ProjectPolicyService.HARPIA_POLICY_GUARD_BLOCK_BEGIN),
            ).toHaveLength(2);

            const absInstalled = yield* service.installGuardHook({ repoPath: absRepo });
            expect(absInstalled.managedByHarpia).toBe(true);
            expect(absInstalled.upToDate).toBe(true);
            expect(absInstalled.hooks?.["post-merge"]?.hookPath).toBe(
              path.join(absHooksDir, "post-merge"),
            );
            expect(yield* fs.exists(path.join(absHooksDir, "post-merge"))).toBe(true);
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("triggerLiveCleanupSweep returns false cleanly when no server is running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "harpia-policy-sweep-stopped-",
        });
        const triggered = yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return yield* triggerLiveCleanupSweep(config);
        }).pipe(Effect.provide(makeTestLayer(tempDir)));
        expect(triggered).toBe(false);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );

  it.effect("signs policy state with PQC hybrid signature and fails closed on disk tampering", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-pqc-" });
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

  it.effect(
    "discovers multi-root child repositories, supports explicit repoPaths, and enforces preflight atomicity",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-multiroot-" });
          const containerDir = path.join(tempDir, "container");
          const repoA = path.join(containerDir, "repo-a");
          const repoB = path.join(containerDir, "repo-b");
          const hiddenRepo = path.join(containerDir, ".hidden-repo");
          const nodeModulesRepo = path.join(containerDir, "node_modules");
          const plainSubdir = path.join(containerDir, "notes");
          const externalRepo = path.join(tempDir, "external-repo");

          for (const dir of [repoA, repoB, hiddenRepo, nodeModulesRepo, externalRepo]) {
            yield* fs.makeDirectory(path.join(dir, ".git", "hooks"), { recursive: true });
            yield* fs.writeFileString(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
          }
          yield* fs.makeDirectory(plainSubdir, { recursive: true });

          yield* Effect.gen(function* () {
            const service = yield* ProjectPolicyService.ProjectPolicyService;

            const status = yield* service.checkGuardHook({
              repoPath: containerDir,
              repoPaths: [externalRepo, repoA],
            });
            expect(status.isGitRepo).toBe(true);
            expect(status.isMultiRoot).toBe(true);
            expect(status.hookPath).toBeNull();
            expect(status.installed).toBe(false);
            expect(status.managedByHarpia).toBe(false);
            expect(status.upToDate).toBe(false);
            expect(status.repositories?.map((repo) => repo.name)).toEqual([
              "external-repo",
              "repo-a",
              "repo-b",
            ]);

            // Preflight atomicity: non-shell hook in repo-b must fail BEFORE touching repo-a.
            const repoBPreCommit = path.join(repoB, ".git", "hooks", "pre-commit");
            yield* fs.writeFileString(repoBPreCommit, "#!/usr/bin/env python3\nprint('custom')\n");
            const conflict = yield* service
              .installGuardHook({ repoPath: containerDir, force: false })
              .pipe(Effect.flip);
            expect(conflict.code).toBe("hook_conflict");
            expect(conflict.detail).toContain("repo-b");
            for (const kind of ProjectPolicyService.ALL_GUARD_HOOK_KINDS) {
              expect(yield* fs.exists(path.join(repoA, ".git", "hooks", kind))).toBe(false);
            }

            // Force install succeeds across all child repos.
            const installed = yield* service.installGuardHook({
              repoPath: containerDir,
              repoPaths: [externalRepo],
              force: true,
            });
            expect(installed.isGitRepo).toBe(true);
            expect(installed.isMultiRoot).toBe(true);
            expect(installed.installed).toBe(true);
            expect(installed.managedByHarpia).toBe(true);
            expect(installed.upToDate).toBe(true);
            expect(installed.repositories).toHaveLength(3);
            for (const repo of installed.repositories ?? []) {
              expect(repo.managedByHarpia).toBe(true);
              expect(repo.upToDate).toBe(true);
              for (const kind of ProjectPolicyService.ALL_GUARD_HOOK_KINDS) {
                expect(repo.hooks[kind].upToDate).toBe(true);
              }
            }
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
