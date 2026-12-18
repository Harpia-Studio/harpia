// oxlint-disable effecttsgo/node-builtin-import -- Tests create temporary fixture directories using node:fs/promises, node:os, and node:path.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  VaultCliProfileId,
  type VaultCliProfileMetadata,
  VaultProfileSlug,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";

import { discoverLocalClis } from "./VaultLocalCliDiscovery.ts";

const tempDirs: Array<string> = [];

const makeTempHome = Effect.fn("VaultLocalCliDiscovery.test.makeTempHome")(function* () {
  const dir = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-cli-discovery-")),
  );
  tempDirs.push(dir);
  return dir;
});

const writeFixture = Effect.fn("VaultLocalCliDiscovery.test.writeFixture")(function* (
  homeDir: string,
  relPath: string,
  content: string,
) {
  const fullPath = NodePath.join(homeDir, relPath);
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
    await NodeFSP.writeFile(fullPath, content, "utf8");
  });
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("VaultLocalCliDiscovery", () => {
  it.layer(NodeServices.layer)("local CLI discovery", (it) => {
    it.effect(
      "discovers AWS SSO profiles (inline and sso-session), cache status, and static credentials without leaking secrets",
      () =>
        Effect.gen(function* () {
          const home = yield* makeTempHome();
          yield* writeFixture(
            home,
            ".aws/config",
            [
              "[sso-session corp-sso]",
              "sso_start_url = https://bidchex.awsapps.com/start",
              "sso_region = us-east-2",
              "",
              "[profile BidChexProduction]",
              "sso_session = corp-sso",
              "sso_account_id = 123456789012",
              "sso_role_name = AdministratorAccess",
              "region = us-east-1",
              "",
              "[profile LegacyStaging]",
              "sso_start_url = https://legacy.awsapps.com/start",
              "sso_region = eu-west-1",
              "sso_account_id = 999888777666",
              "",
            ].join("\n"),
          );
          yield* writeFixture(
            home,
            ".aws/credentials",
            [
              "[default]",
              "aws_access_key_id = AKIA_FAKE_ACCESS_KEY_123",
              "aws_secret_access_key = SUPER_SECRET_AWS_KEY_VALUE_DO_NOT_LEAK",
              "",
            ].join("\n"),
          );
          yield* writeFixture(
            home,
            ".aws/sso/cache/active.json",
            JSON.stringify({
              startUrl: "https://bidchex.awsapps.com/start",
              region: "us-east-2",
              accessToken: "SSO_ACCESS_TOKEN_DO_NOT_LEAK",
              expiresAt: "2026-12-18T18:00:00Z",
            }),
          );
          yield* writeFixture(
            home,
            ".aws/sso/cache/expired.json",
            JSON.stringify({
              startUrl: "https://legacy.awsapps.com/start",
              region: "eu-west-1",
              accessToken: "EXPIRED_SSO_TOKEN_DO_NOT_LEAK",
              expiresAt: "2026-12-18T08:00:00Z",
            }),
          );

          const result = yield* discoverLocalClis({
            homeDir: home,
            existingProfiles: [],
            env: { HOME: home },
            platform: "linux",
            nowMs: Date.parse("2026-12-18T12:00:00Z"),
          });

          const serialized = JSON.stringify(result);
          expect(serialized).not.toContain("SUPER_SECRET_AWS_KEY_VALUE_DO_NOT_LEAK");
          expect(serialized).not.toContain("AKIA_FAKE_ACCESS_KEY_123");
          expect(serialized).not.toContain("SSO_ACCESS_TOKEN_DO_NOT_LEAK");
          expect(serialized).not.toContain("EXPIRED_SSO_TOKEN_DO_NOT_LEAK");

          const prod = result.clis.find((cli) => cli.id === "aws:BidChexProduction");
          expect(prod).toBeDefined();
          expect(prod?.suggestedName).toBe("aws-bidchexproduction");
          expect(prod?.authStatus).toBe("logged_in");
          expect(prod?.extraArgs).toEqual(["--profile", "BidChexProduction"]);
          expect(prod?.sso).toEqual({
            authMode: "sso_device_flow",
            loginArgs: ["sso", "login", "--no-browser"],
            idpAdapter: "aws_sso",
            allowedAuthOrigins: [
              "https://device.sso.us-east-2.amazonaws.com",
              "https://bidchex.awsapps.com",
              "https://us-east-2.signin.aws",
              "https://signin.aws",
              "https://us-east-2.signin.aws.amazon.com",
              "https://signin.aws.amazon.com",
              "https://portal.sso.us-east-2.amazonaws.com",
              "https://oidc.us-east-2.amazonaws.com",
              "https://identitycenter.amazonaws.com",
            ],
            registrationUrl: "https://bidchex.awsapps.com/start",
          });

          const staging = result.clis.find((cli) => cli.id === "aws:LegacyStaging");
          expect(staging?.authStatus).toBe("expired");
          expect(staging?.sso?.allowedAuthOrigins).toContain("https://eu-west-1.signin.aws");
          expect(staging?.sso?.allowedAuthOrigins).toContain(
            "https://device.sso.eu-west-1.amazonaws.com",
          );
          expect(staging?.sso?.allowedAuthOrigins).toContain("https://legacy.awsapps.com");

          const def = result.clis.find((cli) => cli.id === "aws:default");
          expect(def?.suggestedName).toBe("aws");
          expect(def?.authStatus).toBe("logged_in");
          expect(def?.extraArgs).toEqual([]);
          expect(def?.sso?.authMode).toBe("none");
        }),
    );

    it.effect(
      "discovers gh, gcloud, kubectl, docker, stripe, vercel, eas, sentry, twilio, and supabase without leaking tokens",
      () =>
        Effect.gen(function* () {
          const home = yield* makeTempHome();
          yield* writeFixture(
            home,
            ".config/gh/hosts.yml",
            [
              "github.com:",
              "    user: J-Pster",
              "    oauth_token: gho_SECRET_GH_TOKEN_DO_NOT_LEAK",
              "    git_protocol: https",
            ].join("\n"),
          );
          yield* writeFixture(home, ".config/gcloud/active_config", "prod\n");
          yield* writeFixture(
            home,
            ".config/gcloud/configurations/config_prod",
            "[core]\naccount = dev@bidchex.com\nproject = bidder-462016\n",
          );
          yield* writeFixture(home, ".config/gcloud/credentials.db", "sqlite-placeholder");
          yield* writeFixture(
            home,
            ".kube/config",
            "apiVersion: v1\ncurrent-context: prod-eks-cluster\nusers:\n  - user:\n      token: KUBE_SECRET_TOKEN_DO_NOT_LEAK\n",
          );
          yield* writeFixture(
            home,
            ".docker/config.json",
            JSON.stringify({
              auths: {
                "ghcr.io": { auth: "DOCKER_BASE64_SECRET_DO_NOT_LEAK" },
              },
            }),
          );
          yield* writeFixture(
            home,
            ".config/stripe/config.toml",
            "[default]\ntest_mode_api_key = 'sk_test_STRIPE_SECRET_DO_NOT_LEAK'\n",
          );
          yield* writeFixture(
            home,
            ".local/share/com.vercel.cli/auth.json",
            JSON.stringify({ token: "VERCEL_SECRET_DO_NOT_LEAK" }),
          );
          yield* writeFixture(
            home,
            ".expo/state.json",
            JSON.stringify({
              auth: { username: "jpster", sessionSecret: "EXPO_SESSION_SECRET_DO_NOT_LEAK" },
            }),
          );
          yield* writeFixture(home, ".sentryclirc", "[auth]\ntoken=SENTRY_SECRET_DO_NOT_LEAK\n");
          yield* writeFixture(
            home,
            ".twilio-cli/config.json",
            JSON.stringify({
              activeProject: "bidchex-sms",
              projects: { "bidchex-sms": { apiSecret: "TWILIO_SECRET_DO_NOT_LEAK" } },
            }),
          );
          yield* writeFixture(home, ".supabase/access-token", "sbp_SUPABASE_SECRET_DO_NOT_LEAK");

          const result = yield* discoverLocalClis({
            homeDir: home,
            existingProfiles: [],
            env: { HOME: home },
            platform: "linux",
            nowMs: Date.parse("2026-12-18T12:00:00Z"),
          });

          const serialized = JSON.stringify(result);
          for (const secret of [
            "gho_SECRET_GH_TOKEN_DO_NOT_LEAK",
            "KUBE_SECRET_TOKEN_DO_NOT_LEAK",
            "DOCKER_BASE64_SECRET_DO_NOT_LEAK",
            "sk_test_STRIPE_SECRET_DO_NOT_LEAK",
            "VERCEL_SECRET_DO_NOT_LEAK",
            "EXPO_SESSION_SECRET_DO_NOT_LEAK",
            "SENTRY_SECRET_DO_NOT_LEAK",
            "TWILIO_SECRET_DO_NOT_LEAK",
            "sbp_SUPABASE_SECRET_DO_NOT_LEAK",
          ]) {
            expect(serialized).not.toContain(secret);
          }

          const providers = new Set(result.clis.map((cli) => cli.provider));
          expect(providers).toEqual(
            new Set([
              "gh",
              "gcloud",
              "kubectl",
              "docker",
              "stripe",
              "vercel",
              "eas",
              "sentry",
              "twilio",
              "supabase",
            ]),
          );

          const gh = result.clis.find((cli) => cli.provider === "gh");
          expect(gh?.accountLabel).toBe("J-Pster @ github.com");
          expect(gh?.sso?.idpAdapter).toBe("github");

          const gcloud = result.clis.find((cli) => cli.provider === "gcloud");
          expect(gcloud?.accountLabel).toBe("dev@bidchex.com · bidder-462016");
          expect(gcloud?.authStatus).toBe("logged_in");

          const kubectl = result.clis.find((cli) => cli.provider === "kubectl");
          expect(kubectl?.accountLabel).toBe("prod-eks-cluster");

          const eas = result.clis.find((cli) => cli.provider === "eas");
          expect(eas?.accountLabel).toBe("jpster");
        }),
    );

    it.effect("marks alreadyImported profiles and deduplicates suggested slugs", () =>
      Effect.gen(function* () {
        const home = yield* makeTempHome();
        yield* writeFixture(
          home,
          ".aws/config",
          [
            "[profile BidChexProduction]",
            "sso_start_url = https://bidchex.awsapps.com/start",
            "sso_region = us-east-1",
          ].join("\n"),
        );

        const existing: VaultCliProfileMetadata = {
          id: VaultCliProfileId.make("cli-1"),
          name: VaultProfileSlug.make("aws-bidchexproduction"),
          provider: "aws",
          binary: "aws",
          envMapping: {},
          inlineSecretKeys: [],
          allowedSubcommands: [],
          extraArgs: ["--profile", "BidChexProduction"],
          scope: "global",
          scopeKey: null,
          approvalMode: "auto",
          createdAt: "2026-12-18T10:00:00Z",
          updatedAt: "2026-12-18T10:00:00Z",
        };

        const result = yield* discoverLocalClis({
          homeDir: home,
          existingProfiles: [existing],
          env: { HOME: home },
          platform: "linux",
          nowMs: Date.parse("2026-12-18T12:00:00Z"),
        });

        expect(result.clis).toHaveLength(1);
        expect(result.clis[0]?.alreadyImported).toBe(true);
        expect(result.clis[0]?.suggestedName).toBe("aws-bidchexproduction-2");
      }),
    );
  });
});
