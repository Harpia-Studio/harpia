import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ThreadId,
  type VaultSsoChallenge,
} from "@harpia/contracts";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  isActiveVaultSsoChallengeStatus,
  VaultSsoChallengeCard,
} from "../features/threads/VaultSsoChallengeCard";
import { useEnvironments } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { vaultEnvironment } from "../state/vault";

export interface OpenVaultSsoThreadRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function EnvironmentVaultSsoBanner(props: {
  readonly environmentId: EnvironmentId;
  readonly openThread: OpenVaultSsoThreadRef | null;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  if (!canRead) return null;
  return (
    <AuthorizedEnvironmentVaultSsoBanner
      environmentId={props.environmentId}
      openThread={props.openThread}
    />
  );
}

function AuthorizedEnvironmentVaultSsoBanner(props: {
  readonly environmentId: EnvironmentId;
  readonly openThread: OpenVaultSsoThreadRef | null;
}) {
  const challenges = useAtomValue(vaultEnvironment.ssoChallengesAtom(props.environmentId));

  const seenIds = new Set<string>();
  const visibleChallenges: VaultSsoChallenge[] = [];
  for (const challenge of challenges) {
    if (!isActiveVaultSsoChallengeStatus(challenge.status)) continue;
    if (seenIds.has(challenge.id)) continue;
    seenIds.add(challenge.id);
    if (
      props.openThread !== null &&
      props.openThread.environmentId === props.environmentId &&
      challenge.threadId === props.openThread.threadId
    ) {
      continue;
    }
    visibleChallenges.push(challenge);
  }

  if (visibleChallenges.length === 0) return null;

  return (
    <View className="gap-2">
      {visibleChallenges.map((challenge) => (
        <VaultSsoChallengeCard
          key={challenge.id}
          environmentId={props.environmentId}
          challenge={challenge}
          compact
        />
      ))}
    </View>
  );
}

/**
 * Surfaces active CLI Vault SSO challenges outside the currently open thread so challenges
 * triggered from Settings, background threads, or CLI runs remain reachable everywhere.
 */
export function VaultSsoGlobalBanner(props: { readonly openThread: OpenVaultSsoThreadRef | null }) {
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );

  if (connectedEnvironments.length === 0) return null;

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        top: insets.top + 8,
        left: 12,
        right: 12,
        zIndex: 50,
      }}
    >
      <View pointerEvents="box-none" className="mx-auto w-full max-w-md gap-2">
        {connectedEnvironments.map((environment) => (
          <EnvironmentVaultSsoBanner
            key={environment.environmentId}
            environmentId={environment.environmentId}
            openThread={props.openThread}
          />
        ))}
      </View>
    </View>
  );
}
