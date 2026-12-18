import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type VaultSsoChallenge,
} from "@harpia/contracts";

import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { vaultAtoms } from "~/state/vault";
import type { ThreadRouteTarget } from "~/threadRoutes";
import { VaultSsoChallengeCard } from "./chat/VaultSsoChallengeCard";

const ssoChallengesListAtom = environmentAtomList(
  "web-vault-sso-challenges",
  vaultAtoms.ssoChallengesAtom,
);

interface EnvironmentSsoEntry {
  readonly environmentId: EnvironmentId;
  readonly challenge: VaultSsoChallenge;
}

function isActiveChallenge(challenge: VaultSsoChallenge): boolean {
  return (
    challenge.status === "pending" ||
    challenge.status === "authenticating" ||
    challenge.status === "captcha_fallback"
  );
}

/**
 * Surfaces active CLI Vault SSO challenges outside the currently open thread across all connected
 * environments so challenges triggered from Settings, background threads, or CLI runs remain
 * reachable everywhere.
 */
export function VaultSsoGlobalBanner({
  shownTarget,
  modalOpen,
}: {
  readonly shownTarget: ThreadRouteTarget | null;
  readonly modalOpen: boolean;
}) {
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const permittedEnvironmentIds = useEnvironmentsWithScope(
    connectedEnvironments,
    AuthProvidersManageScope,
  );
  const authorizedEnvironmentIds = connectedEnvironments
    .map((environment) => environment.environmentId)
    .filter((environmentId) => permittedEnvironmentIds.has(environmentId));

  const challengesByEnvironment = useAtomValue(
    ssoChallengesListAtom(environmentIdsKey(authorizedEnvironmentIds)),
  );

  const openThreadRef = !modalOpen && shownTarget?.kind === "server" ? shownTarget.threadRef : null;

  const seenIds = new Set<string>();
  const visibleEntries: EnvironmentSsoEntry[] = [];
  for (let index = 0; index < authorizedEnvironmentIds.length; index++) {
    const environmentId = authorizedEnvironmentIds[index]!;
    const challenges = challengesByEnvironment[index] ?? [];
    for (const challenge of challenges) {
      if (!isActiveChallenge(challenge)) continue;
      if (seenIds.has(challenge.id)) continue;
      seenIds.add(challenge.id);
      if (
        openThreadRef !== null &&
        openThreadRef.environmentId === environmentId &&
        challenge.threadId === openThreadRef.threadId
      ) {
        continue;
      }
      visibleEntries.push({ environmentId, challenge });
    }
  }

  if (visibleEntries.length === 0) return null;

  return (
    <div
      id="vault-sso-global-banner"
      data-vault-sso-banner=""
      tabIndex={-1}
      className="fixed inset-0 z-90 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs outline-none [-webkit-app-region:no-drag]"
    >
      <div className="flex w-full max-w-md flex-col gap-3">
        {visibleEntries.map(({ environmentId, challenge }) => (
          <VaultSsoChallengeCard
            key={challenge.id}
            environmentId={environmentId}
            challenge={challenge}
          />
        ))}
      </div>
    </div>
  );
}
