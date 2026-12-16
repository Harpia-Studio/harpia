import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type VaultSsoChallenge,
} from "@harpia/contracts";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { PresentedGroup } from "../navigation/createSheetStackNavigator.tsx";
import { activeNavigationRouteAtom } from "../navigation/rootNavigation.ts";
import { environmentPresentations } from "../state/environments.ts";
import { useEnvironmentScope } from "../state/server.ts";
import { vaultEnvironment } from "../state/vault.ts";
import { Button } from "../ui/Button.tsx";
import { ScrollPage } from "../ui/ScrollPage.tsx";
import { useTheme } from "../ui/theme.ts";
import {
  isActiveVaultSsoStatus,
  VaultSsoChallengeCard,
} from "../features/thread/VaultSsoChallengeCard.tsx";

interface EnvironmentSsoEntry {
  readonly environmentId: EnvironmentId;
  readonly challenge: VaultSsoChallenge;
}

/**
 * Surfaces active CLI Vault SSO challenges outside the currently open thread across connected
 * environments, deduplicated by challengeId, inside a native sheet.
 */
export function VaultSsoGlobalBanner() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const activeRoute = useAtomValue(activeNavigationRouteAtom);
  const [byEnvironment, setByEnvironment] = useState<
    Readonly<Record<string, ReadonlyArray<VaultSsoChallenge>>>
  >({});
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const theme = useTheme();
  const m = useMessages();

  const connectedEnvironmentIds = [...presentations.entries()].flatMap(
    ([environmentId, presentation]) =>
      presentation.connection.phase === "connected" ? [environmentId] : [],
  );

  const openThreadRef = activeRoute.threadRef;
  const seenIds = new Set<string>();
  const visibleEntries: EnvironmentSsoEntry[] = [];

  for (const environmentId of connectedEnvironmentIds) {
    const challenges = byEnvironment[environmentId] ?? [];
    for (const challenge of challenges) {
      if (!isActiveVaultSsoStatus(challenge.status)) continue;
      if (seenIds.has(challenge.id)) continue;
      seenIds.add(challenge.id);
      if (dismissedIds.has(challenge.id)) continue;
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

  const dismissVisible = () => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      for (const entry of visibleEntries) next.add(entry.challenge.id);
      return next;
    });
  };

  return (
    <>
      {connectedEnvironmentIds.map((environmentId) => (
        <EnvironmentSsoChallengeWatcher
          key={environmentId}
          environmentId={environmentId}
          onChange={(challenges) =>
            setByEnvironment((prev) =>
              prev[environmentId] === challenges ? prev : { ...prev, [environmentId]: challenges },
            )
          }
        />
      ))}
      {visibleEntries.length > 0 ? (
        <PresentedGroup presentation="formSheet" detents={[0.55, 0.85]} onDismiss={dismissVisible}>
          <ScrollPage
            gap={14}
            paddingTop={20}
            paddingBottom={28}
            paddingHorizontal={16}
            background={theme.screen}
          >
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
                {m(msg("CLI SSO Sign-In Required"))}
              </Text>
              <Button label={m(msg("Dismiss"))} tone="text" compact onPress={dismissVisible} />
            </View>
            {visibleEntries.map(({ environmentId, challenge }) => (
              <VaultSsoChallengeCard
                key={challenge.id}
                environmentId={environmentId}
                challenge={challenge}
                compact
              />
            ))}
          </ScrollPage>
        </PresentedGroup>
      ) : null}
    </>
  );
}

function EnvironmentSsoChallengeWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly onChange: (challenges: ReadonlyArray<VaultSsoChallenge>) => void;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  if (!canRead) return null;
  return (
    <AuthorizedSsoChallengeWatcher environmentId={props.environmentId} onChange={props.onChange} />
  );
}

function AuthorizedSsoChallengeWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly onChange: (challenges: ReadonlyArray<VaultSsoChallenge>) => void;
}) {
  const { onChange } = props;
  const challenges = useAtomValue(vaultEnvironment.ssoChallengesAtom(props.environmentId));

  useEffect(() => {
    onChange(challenges);
  }, [challenges, onChange]);

  return null;
}
