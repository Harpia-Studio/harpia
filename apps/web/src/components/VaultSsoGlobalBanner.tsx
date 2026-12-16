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
      className="pointer-events-none fixed right-4 top-3 z-90 flex w-full max-w-md flex-col gap-2 outline-none"
    >
      {visibleEntries.map(({ environmentId, challenge }) => (
        <div key={challenge.id} className="pointer-events-auto [-webkit-app-region:no-drag]">
          <VaultSsoChallengeCard environmentId={environmentId} challenge={challenge} compact />
        </div>
      ))}
    </div>
  );
}
