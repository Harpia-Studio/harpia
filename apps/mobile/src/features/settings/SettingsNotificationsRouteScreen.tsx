import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import { msg, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { managedCapabilityDenial } from "@harpia/client-runtime/contract-labels";
import {
  AuthRelayConfigureScope,
  AuthRelayWriteScope,
  type EnvironmentId,
} from "@harpia/contracts";
import { readEnvironmentScope } from "../../state/session";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAuth } from "@clerk/expo";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m as resolveMessage } from "../../i18n/messages";

import {
  createEnvironmentCommand,
  isAtomCommandInterrupted,
  reportAtomCommandResult,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@harpia/client-runtime/state/runtime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import type { NotificationSoundId } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush } from "../agent-awareness/capabilities";
import {
  configureAndroidAlertAudio,
  consumePendingAndroidMonitorPaused,
  isAndroidIgnoringBatteryOptimizations,
  openAndroidBatteryOptimizationSettings,
  openAndroidLiveUpdateSettings,
  supportsAndroidBackgroundMonitor,
  supportsAndroidBatteryOptimizationSettings,
  supportsAndroidLiveUpdateSettings,
} from "../agent-awareness/androidNotifications";
import {
  canPreviewNotificationSound,
  DEFAULT_NOTIFICATION_SOUND,
  NOTIFICATION_SOUND_OPTIONS,
  playNotificationSoundPreview,
  stopNotificationSoundPreview,
} from "../agent-awareness/notificationSound";
import {
  LiveActivityEnvironmentUpdateError,
  setLiveActivityUpdatesEnabled,
} from "../agent-awareness/liveActivityPreferences";
import {
  getLocalMonitorRunningSnapshot,
  refreshLocalNotificationsPermission,
  sendLocalTestNotification,
  subscribeLocalMonitorStatus,
} from "../agent-awareness/localThreadNotifications";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  agentAwarenessNotificationsReady,
  getAgentAwarenessRegistrationStatus,
  refreshAgentAwarenessRegistration,
  subscribeAgentAwarenessRegistrationStatus,
  updateAgentAwarenessRegistrationPreferences,
} from "../agent-awareness/remoteRegistration";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  CloudEnvironmentLinkError,
  linkEnvironmentToCloudWithPreference,
  updateLinkedEnvironmentLiveActivityPreference,
} from "../cloud/linkEnvironment";
import { refreshManagedRelayEnvironments } from "../cloud/managedRelayState";
import { hasCloudPublicConfig, resolveRelayClerkTokenOptions } from "../cloud/publicConfig";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { runtime } from "../../lib/runtime";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { resolveAgentAwarenessPlatformPresentation } from "./SettingsRouteScreen.logic";

const updateLiveActivityPreference = createEnvironmentCommand(connectionAtomRuntime, {
  label: "updateLiveActivityPreference",
  execute: updateLinkedEnvironmentLiveActivityPreference,
});

const linkLiveActivityEnvironment = createEnvironmentCommand(connectionAtomRuntime, {
  label: "linkLiveActivityEnvironment",
  execute: linkEnvironmentToCloudWithPreference,
});

const isLiveActivityEnvironmentUpdateError = Schema.is(LiveActivityEnvironmentUpdateError);
const isCloudEnvironmentLinkError = Schema.is(CloudEnvironmentLinkError);

function toCloudEnvironmentLinkError(cause: unknown, message: string) {
  return isCloudEnvironmentLinkError(cause)
    ? cause
    : new CloudEnvironmentLinkError({ message, cause });
}

const updateEnvironmentPreference = Effect.fn("updateEnvironmentPreference")(function* (
  environmentId: EnvironmentId,
  enabled: boolean,
) {
  const exit = yield* Effect.exit(
    updateLiveActivityPreference.run(appAtomRegistry, { environmentId, input: enabled }),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  return yield* toCloudEnvironmentLinkError(
    Cause.squash(exit.cause),
    resolveMessage(msg("Could not update the environment's Live Activity preference.")),
  );
});

const saveLocalPreference = (liveActivitiesEnabled: boolean) =>
  saveMobilePreferences.run(appAtomRegistry, { liveActivitiesEnabled });

const linkEnvironmentWithPreference = Effect.fn("linkEnvironmentWithPreference")(function* (
  environmentId: EnvironmentId,
  input: { readonly clerkToken: string; readonly liveActivitiesEnabled: boolean },
) {
  const exit = yield* Effect.exit(
    linkLiveActivityEnvironment.run(appAtomRegistry, { environmentId, input }),
  );
  if (Exit.isSuccess(exit)) return;
  return yield* toCloudEnvironmentLinkError(
    Cause.squash(exit.cause),
    resolveMessage(msg("Could not configure environment relay access.")),
  );
});

/**
 * A policy that turns Connect off refuses relay links and preferences, which would fail the
 * whole batch, so those environments are skipped like ones this session cannot configure.
 */
function canManageConnect(
  environmentId: EnvironmentId,
  scope: typeof AuthRelayConfigureScope | typeof AuthRelayWriteScope,
) {
  const policy = appAtomRegistry.get(
    serverEnvironment.configValueAtom(environmentId),
  )?.managedPolicy;
  return (
    readEnvironmentScope(environmentId, scope) &&
    managedCapabilityDenial(policy, "connect") === undefined
  );
}

type NotificationStatus = "checking" | "enabled" | "disabled" | "unsupported";
type LiveActivityStatus = "checking" | "enabled" | "disabled" | "signed-out" | "linking";

export const notificationStatusAtom = makePermissionStatusAtom<NotificationStatus>({
  label: "mobile:notification-permission",
  initial: "checking",
  read: async () => {
    if (Platform.OS !== "ios" && Platform.OS !== "android") return "unsupported";
    const result = await settlePromise(() => Notifications.getPermissionsAsync());
    if (result._tag === "Failure") {
      reportAtomCommandResult(result, { label: "notification permission refresh" });
      return "disabled";
    }
    void refreshLocalNotificationsPermission();
    return result.value.granted ? "enabled" : "disabled";
  },
});

type LiveActivityBasis = {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly preferencesResult: unknown;
};

function liveActivityStatusFrom(
  isLoaded: boolean,
  isSignedIn: boolean | undefined,
  preferencesResult: AsyncResult.AsyncResult<{ readonly liveActivitiesEnabled?: boolean }, unknown>,
): LiveActivityStatus {
  if (!isLoaded) return "checking";
  if (!isSignedIn) return "signed-out";
  if (AsyncResult.isFailure(preferencesResult)) return "enabled";
  if (!AsyncResult.isSuccess(preferencesResult)) return "checking";
  return preferencesResult.value.liveActivitiesEnabled === false ? "disabled" : "enabled";
}

function useDeviceRegistered(): boolean {
  const status = useSyncExternalStore(
    subscribeAgentAwarenessRegistrationStatus,
    getAgentAwarenessRegistrationStatus,
    () => "unknown" as const,
  );
  return status === "registered";
}

function useNotificationsReady(): boolean {
  return useSyncExternalStore(
    subscribeAgentAwarenessRegistrationStatus,
    agentAwarenessNotificationsReady,
    () => false,
  );
}

function useLocalMonitorRunning(): boolean {
  return useSyncExternalStore(
    subscribeLocalMonitorStatus,
    getLocalMonitorRunningSnapshot,
    () => false,
  );
}

export function SettingsNotificationsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const cloudConfigured = hasCloudPublicConfig();

  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <DirectNotificationsSection cloudConfigured={cloudConfigured} />
        {cloudConfigured ? <CloudPushNotificationsSection /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function DirectNotificationsSection(props: { readonly cloudConfigured: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const notificationStatus = useAtomValue(notificationStatusAtom);
  const setNotificationStatus = useAtomSet(notificationStatusAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const monitorRunning = useLocalMonitorRunning();
  const [testing, setTesting] = useState(false);
  const [savingOnlyWhenNeeded, setSavingOnlyWhenNeeded] = useState(false);
  const [batteryUnrestricted, setBatteryUnrestricted] = useState(() =>
    isAndroidIgnoringBatteryOptimizations(),
  );

  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const localEnabled =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.localNotificationsEnabled !== false;
  const backgroundMonitorEnabled =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.backgroundMonitorEnabled !== false;
  const notificationsOnlyWhenNeeded =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.notificationsOnlyWhenNeeded === true;
  const notificationSound: NotificationSoundId =
    AsyncResult.isSuccess(preferencesResult) && preferencesResult.value.notificationSound
      ? preferencesResult.value.notificationSound
      : DEFAULT_NOTIFICATION_SOUND;
  const vibrationEnabled =
    !AsyncResult.isSuccess(preferencesResult) ||
    preferencesResult.value.notificationVibrationEnabled !== false;
  const supportsMonitor = Platform.OS === "android" && supportsAndroidBackgroundMonitor();
  const supportsBatteryCheck = supportsAndroidBatteryOptimizationSettings();

  useFocusEffect(
    useCallback(() => {
      if (supportsBatteryCheck) {
        setBatteryUnrestricted(isAndroidIgnoringBatteryOptimizations());
      }
      return () => {
        stopNotificationSoundPreview();
      };
    }, [supportsBatteryCheck]),
  );

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- refreshes Android battery exemption status when returning from system Settings
  useEffect(() => {
    if (!supportsBatteryCheck) return;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        setBatteryUnrestricted(isAndroidIgnoringBatteryOptimizations());
      }
    });
    return () => sub.remove();
  }, [supportsBatteryCheck]);

  const requestSystemPermission = async (): Promise<boolean> => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Notifications unavailable`,
          error instanceof Error
            ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
            : gt`Could not request notification permission.`,
        );
      }
      return false;
    }
    if (result.value.type === "granted") {
      setNotificationStatus("enabled");
      await refreshLocalNotificationsPermission();
      return true;
    }
    if (result.value.type === "unsupported") {
      setNotificationStatus("unsupported");
      Dialog.alert(
        gt`Notifications unavailable`,
        gt`Agent notifications are unavailable on this platform.`,
      );
      return false;
    }
    setNotificationStatus("disabled");
    if (result.value.canAskAgain) {
      Dialog.alert(gt`Notifications disabled`, gt`Notifications were not enabled.`);
      return false;
    }
    Dialog.alert(
      gt`Notifications disabled`,
      gt`Notifications were denied for this app. Open Settings to enable them.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
    return false;
  };

  const handleLocalAlertsToggle = async (enabled: boolean) => {
    void Haptics.selectionAsync();
    if (!enabled) {
      await savePreferences({ localNotificationsEnabled: false });
      return;
    }
    const granted = notificationStatus === "enabled" || (await requestSystemPermission());
    if (!granted) return;
    await savePreferences({ localNotificationsEnabled: true });
    await refreshLocalNotificationsPermission();
  };

  const handleOnlyWhenNeededChange = async (value: boolean) => {
    void Haptics.selectionAsync();
    setSavingOnlyWhenNeeded(true);
    const saved = await savePreferences({ notificationsOnlyWhenNeeded: value });
    if (saved._tag === "Success" && props.cloudConfigured) {
      await runtime.runPromiseExit(
        updateAgentAwarenessRegistrationPreferences({ notificationsOnlyWhenNeeded: value }),
      );
    }
    setSavingOnlyWhenNeeded(false);
  };

  const handleBackgroundMonitorToggle = async (enabled: boolean) => {
    void Haptics.selectionAsync();
    if (enabled && notificationStatus !== "enabled") {
      const granted = await requestSystemPermission();
      if (!granted) return;
    }
    const saved = await savePreferences({
      backgroundMonitorEnabled: enabled,
      ...(enabled ? { localNotificationsEnabled: true } : {}),
    });
    if (enabled && saved._tag === "Success" && Platform.OS === "android") {
      consumePendingAndroidMonitorPaused();
    }
    await refreshLocalNotificationsPermission();
  };

  const handleSendTest = async () => {
    if (testing) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setTesting(true);
    const result = await sendLocalTestNotification().finally(() => {
      setTesting(false);
    });
    if (result.ok) {
      setNotificationStatus("enabled");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    if (result.reason === "denied") {
      setNotificationStatus("disabled");
      Dialog.alert(
        gt`Notifications disabled`,
        gt`Allow notifications for ${{ product: "Harpia" }} in system Settings to receive agent alerts.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
        ],
      );
      return;
    }
    Dialog.alert(gt`Could not send test notification`, result.detail);
  };

  const handleSelectSound = async (
    soundId: NotificationSoundId,
    previewKind: "input" | "completion",
  ) => {
    void Haptics.selectionAsync();
    playNotificationSoundPreview(soundId, previewKind);
    if (Platform.OS === "android") {
      configureAndroidAlertAudio(soundId, vibrationEnabled);
    }
    await savePreferences({ notificationSound: soundId });
  };

  const handleVibrationChange = async (enabled: boolean) => {
    void Haptics.selectionAsync();
    if (Platform.OS === "android") {
      configureAndroidAlertAudio(notificationSound, enabled);
    }
    await savePreferences({ notificationVibrationEnabled: enabled });
  };

  const alertsActive = notificationStatus === "enabled" && localEnabled;

  return (
    <>
      <SettingsSection title={gt`Agent alerts`}>
        <SettingsSwitchRow
          icon="bell.badge"
          label={gt`Agent notifications`}
          subtitle={
            notificationStatus === "disabled"
              ? gt`System permission is off. Turn on to allow alerts over Tailscale, LAN, or Connect.`
              : gt`Alert when an agent needs approval, asks a question, fails, or finishes.`
          }
          disabled={notificationStatus === "checking" || notificationStatus === "unsupported"}
          value={alertsActive}
          onValueChange={(value) => void handleLocalAlertsToggle(value)}
        />
        <SettingsSwitchRow
          icon="person.badge.clock"
          label={gt`Only when a thread needs you`}
          subtitle={gt`Approvals, questions and failures. Finished turns stay quiet.`}
          disabled={!preferencesReady || savingOnlyWhenNeeded}
          value={notificationsOnlyWhenNeeded}
          onValueChange={(value) => void handleOnlyWhenNeededChange(value)}
        />
        {supportsMonitor ? (
          <SettingsSwitchRow
            icon="bolt.circle"
            label={gt`Background monitoring`}
            subtitle={
              monitorRunning
                ? gt`Running: stays connected even when you close Harpia from Recents.`
                : gt`Keeps Tailscale and LAN connections alive in the background even after closing Harpia.`
            }
            disabled={!preferencesReady || notificationStatus === "checking"}
            value={alertsActive && backgroundMonitorEnabled}
            onValueChange={(value) => void handleBackgroundMonitorToggle(value)}
          />
        ) : null}
        {supportsBatteryCheck ? (
          <SettingsRow
            icon="battery.100"
            label={gt`Battery optimization`}
            value={
              batteryUnrestricted
                ? gt`Unrestricted: Android will not pause background alerts.`
                : gt`Optimized: tap to set Unrestricted battery so closed-app alerts stay reliable.`
            }
            valuePosition="below"
            onPress={() => {
              void Haptics.selectionAsync();
              if (!openAndroidBatteryOptimizationSettings()) {
                void Linking.openSettings();
              }
            }}
          />
        ) : null}
        <SettingsRow
          icon="bell.badge"
          label={testing ? gt`Sending test notification…` : gt`Send test notification`}
          value={gt`Verifies permission, sound, and tap-to-open right now.`}
          valuePosition="below"
          disabled={testing}
          onPress={() => void handleSendTest()}
        />
        {supportsAndroidLiveUpdateSettings() ? (
          <SettingsRow
            icon="slider.horizontal.3"
            label={gt`Live Update Settings`}
            value={gt`Promote ongoing agent status to the status bar chip on Android 16+.`}
            valuePosition="below"
            onPress={() => {
              void openAndroidLiveUpdateSettings().catch(() => {
                Dialog.alert(
                  gt`Couldn't open Settings`,
                  gt`Open Android Settings, select ${{ product: "Harpia" }}, then enable Live Updates in Notifications.`,
                );
              });
            }}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title={gt`Sound & haptics`}>
        <View>
          {NOTIFICATION_SOUND_OPTIONS.map((option, index) => {
            const selected = notificationSound === option.id;
            const canPreview = canPreviewNotificationSound(option.id, Platform.OS);
            return (
              <View
                key={option.id}
                className={index > 0 ? "border-t border-border-subtle" : undefined}
              >
                <RowPressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={m(option.label)}
                  disabled={!preferencesReady}
                  onPress={() => void handleSelectSound(option.id, option.previewKind)}
                  className={cn(
                    "min-h-[58px] flex-row items-center gap-3 px-4 py-3",
                    !preferencesReady && "opacity-50",
                  )}
                >
                  <View className="size-6 shrink-0 items-center justify-center">
                    {selected ? (
                      <SymbolView
                        name="checkmark"
                        size={17}
                        tintColorClassName="accent-primary-text"
                        type="monochrome"
                        weight="semibold"
                      />
                    ) : (
                      <SymbolView
                        name={option.id === "silent" ? "speaker.slash" : "speaker.wave.2"}
                        size={16}
                        tintColorClassName="accent-icon-muted"
                      />
                    )}
                  </View>
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text
                      className={cn(
                        "text-sm text-foreground",
                        selected ? "font-harpia-semibold" : "font-harpia-medium",
                      )}
                    >
                      {m(option.label)}
                    </Text>
                    <Text className="text-xs text-foreground-muted">{m(option.detail)}</Text>
                  </View>
                  {canPreview ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Preview ${{ sound: m(option.label) }}`}
                      hitSlop={4}
                      onPress={(event) => {
                        event.stopPropagation();
                        void Haptics.selectionAsync();
                        playNotificationSoundPreview(option.id, option.previewKind);
                      }}
                      className="size-10 shrink-0 items-center justify-center rounded-full bg-subtle active:opacity-70"
                    >
                      <SymbolView
                        name="play.fill"
                        size={13}
                        tintColorClassName="accent-foreground"
                      />
                    </Pressable>
                  ) : null}
                </RowPressable>
              </View>
            );
          })}
        </View>
        {Platform.OS === "android" ? (
          <View className="border-t border-border-subtle">
            <SettingsSwitchRow
              icon="iphone.radiowaves.left.and.right"
              label={gt`Vibration`}
              subtitle={gt`Vibrate when an agent alert arrives.`}
              disabled={!preferencesReady}
              value={vibrationEnabled}
              onValueChange={(value) => void handleVibrationChange(value)}
            />
          </View>
        ) : null}
      </SettingsSection>
    </>
  );
}

function CloudPushNotificationsSection() {
  const gt = useGT();
  const m = useMessages();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const agentAwarenessPushAvailable = supportsAgentAwarenessPush();
  const agentAwarenessPlatform = resolveAgentAwarenessPlatformPresentation(Platform.OS, m);
  const agentAwarenessSubtitle =
    Platform.OS === "android" && !agentAwarenessPushAvailable
      ? gt`Install a newer app build to enable cloud push`
      : agentAwarenessPlatform.subtitle;
  const navigation = useNavigation();
  const { getToken, isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { savedConnectionsById } = useSavedRemoteConnections();
  const notificationStatus = useAtomValue(notificationStatusAtom);
  const setNotificationStatus = useAtomSet(notificationStatusAtom);
  const [liveActivityOverride, setLiveActivityOverride] = useState<{
    readonly status: LiveActivityStatus;
    readonly basis: LiveActivityBasis;
  } | null>(null);
  const liveActivityBasis: LiveActivityBasis = { isLoaded, isSignedIn, preferencesResult };
  const liveActivityStatus =
    liveActivityOverride !== null &&
    liveActivityOverride.basis.isLoaded === isLoaded &&
    liveActivityOverride.basis.isSignedIn === isSignedIn &&
    liveActivityOverride.basis.preferencesResult === preferencesResult
      ? liveActivityOverride.status
      : liveActivityStatusFrom(isLoaded, isSignedIn, preferencesResult);
  const setLiveActivityStatus = (status: LiveActivityStatus) =>
    setLiveActivityOverride({ status, basis: liveActivityBasis });
  const liveActivityWriteInFlight = useRef(false);
  const deviceRegistered = useDeviceRegistered();
  const notificationsReady = useNotificationsReady();
  const liveActivitiesPreferenceEnabled = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.liveActivitiesEnabled !== false
    : true;
  const canClearLiveActivitiesPreference =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.liveActivitiesEnabled !== false;

  const connections = Object.values(savedConnectionsById);
  const environmentCount = connections.length;

  const requestNotifications = async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(
        requestAgentNotificationPermission.pipe(
          Effect.tap((permission) =>
            permission.type === "granted" ? refreshAgentAwarenessRegistration() : Effect.void,
          ),
        ),
      ),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Notifications unavailable`,
          error instanceof Error
            ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
            : gt`Could not request notification permission.`,
        );
      }
      return;
    }
    if (result.value.type === "granted") {
      setNotificationStatus("enabled");
      await refreshLocalNotificationsPermission();
      if (!agentAwarenessNotificationsReady()) {
        Dialog.alert(
          gt`Couldn't finish enabling cloud push`,
          gt`Notification access was granted, but this device could not be registered with ${{ product: "Harpia Connect" }}. Local alerts will still work while connected.`,
        );
      }
      return;
    }
    if (result.value.type === "unsupported") {
      setNotificationStatus("unsupported");
      Dialog.alert(
        gt`Notifications unavailable`,
        gt`Agent notifications are unavailable on this platform.`,
      );
      return;
    }
    setNotificationStatus("disabled");
    if (result.value.canAskAgain) {
      Dialog.alert(gt`Notifications disabled`, gt`Notifications were not enabled.`);
      return;
    }
    Dialog.alert(
      gt`Notifications disabled`,
      gt`Notifications were denied for this app. Open Settings to enable them.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  const promptSignIn = () => {
    Dialog.alert(
      gt`Sign in to ${{ product: "Harpia Connect" }}`,
      gt`Cloud push updates require ${{ product: "Harpia Connect" }} so relay can deliver updates while the app is closed.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Continue`,
          onPress: () => navigation.navigate("SettingsAuth"),
        },
      ],
    );
  };

  const linkEnvironments = async () => {
    if (!isSignedIn) {
      promptSignIn();
      return;
    }

    setLiveActivityStatus("linking");
    if (Platform.OS === "android") {
      const permission = await settleAsyncResult(() =>
        runtime.runPromiseExit(requestAgentNotificationPermission),
      );
      if (permission._tag === "Failure") {
        setLiveActivityStatus("disabled");
        const error = squashAtomCommandFailure(permission);
        Dialog.alert(
          gt`Ongoing activity unavailable`,
          error instanceof Error
            ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
            : gt`Could not enable agent notifications.`,
        );
        return;
      }
      if (permission.value.type !== "granted") {
        setLiveActivityStatus("disabled");
        Dialog.alert(
          gt`Notification permission needed`,
          gt`Enable notifications in system Settings to show ongoing agent activity.`,
          [
            { text: gt`Cancel`, style: "cancel" },
            { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
          ],
        );
        return;
      }
      setNotificationStatus("enabled");
      await refreshLocalNotificationsPermission();
    }
    const tokenResult = await settlePromise(() => getToken(resolveRelayClerkTokenOptions()));
    if (tokenResult._tag === "Failure") {
      setLiveActivityStatus("disabled");
      const error = squashAtomCommandFailure(tokenResult);
      Dialog.alert(
        Platform.OS === "android"
          ? gt`Ongoing activity unavailable`
          : gt`Live Activities unavailable`,
        error instanceof Error
          ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
          : gt`Could not enable agent activity updates.`,
      );
      return;
    }
    if (!tokenResult.value) {
      promptSignIn();
      setLiveActivityStatus("signed-out");
      return;
    }

    const updateResult = await settleAsyncResult(() =>
      runtime.runPromiseExit(
        setLiveActivityUpdatesEnabled({
          updateEnvironment: updateEnvironmentPreference,
          linkEnvironment: linkEnvironmentWithPreference,
          saveLocalPreference,
          canConfigureEnvironment: (id) =>
            canManageConnect(id, AuthRelayConfigureScope) &&
            canManageConnect(id, AuthRelayWriteScope),
          canUpdateEnvironment: (id) => canManageConnect(id, AuthRelayWriteScope),
          enabled: true,
          previousEnabled: liveActivitiesPreferenceEnabled,
          clerkToken: tokenResult.value,
          connections,
        }),
      ),
    );
    if (updateResult._tag === "Failure") {
      setLiveActivityStatus("disabled");
      if (!isAtomCommandInterrupted(updateResult)) {
        const error = squashAtomCommandFailure(updateResult);
        if (reportPartialEnvironmentUpdate(error)) return;
        Dialog.alert(
          Platform.OS === "android"
            ? gt`Ongoing activity unavailable`
            : gt`Live Activities unavailable`,
          error instanceof Error
            ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
            : gt`Could not enable agent activity updates.`,
        );
      }
      return;
    }

    refreshManagedRelayEnvironments();
    setLiveActivityStatus("enabled");
    if (updateResult.value) {
      Dialog.alert(
        gt`Some environments need an update`,
        gt`The device preference was saved. Update older environment servers to apply the setting there.`,
      );
    } else if (getAgentAwarenessRegistrationStatus() === "registered") {
      Dialog.alert(
        Platform.OS === "android" ? gt`Ongoing activity enabled` : gt`Live Activities enabled`,
        environmentCount > 0
          ? gt`Agent activity updates are enabled for eligible environments.`
          : gt`Agent activity updates are enabled. Add an environment to start receiving updates.`,
      );
    } else {
      Dialog.alert(
        gt`Couldn't finish enabling activity updates`,
        gt`This device could not be registered with ${{ product: "Harpia Connect" }}, so activity updates won't appear yet. They'll start once registration succeeds.`,
      );
    }
  };

  const handleDeviceNotificationsChange = (enabled: boolean) => {
    if (enabled) {
      if (!isSignedIn) {
        promptSignIn();
        return;
      }
      void requestNotifications();
      return;
    }

    Dialog.alert(
      gt`Disable notifications`,
      gt`Open system Settings to disable notifications for ${{ product: "Harpia" }}.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  async function disableLiveActivities() {
    let token: string | null = null;
    if (isSignedIn) {
      const tokenResult = await settlePromise(() => getToken(resolveRelayClerkTokenOptions()));
      if (tokenResult._tag === "Failure") {
        setLiveActivityStatus("enabled");
        reportAtomCommandResult(tokenResult, {
          label: "live activity disable token lookup",
        });
        return;
      }
      token = tokenResult.value;
    }

    const updateResult = await settleAsyncResult(() =>
      runtime.runPromiseExit(
        setLiveActivityUpdatesEnabled({
          updateEnvironment: updateEnvironmentPreference,
          linkEnvironment: linkEnvironmentWithPreference,
          saveLocalPreference,
          canConfigureEnvironment: (id) =>
            canManageConnect(id, AuthRelayConfigureScope) &&
            canManageConnect(id, AuthRelayWriteScope),
          canUpdateEnvironment: (id) => canManageConnect(id, AuthRelayWriteScope),
          enabled: false,
          previousEnabled: liveActivitiesPreferenceEnabled,
          clerkToken: token,
          connections,
        }),
      ),
    );
    if (updateResult._tag === "Failure") {
      setLiveActivityStatus(isSignedIn ? "enabled" : "signed-out");
      if (isAtomCommandInterrupted(updateResult)) return;
      const error = squashAtomCommandFailure(updateResult);
      if (reportPartialEnvironmentUpdate(error)) return;
      reportAtomCommandResult(updateResult, { label: "live activity disable" });
      Dialog.alert(
        Platform.OS === "android"
          ? gt`Ongoing activity unavailable`
          : gt`Live Activities unavailable`,
        error instanceof Error
          ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
          : gt`Could not turn off agent activity updates.`,
      );
      return;
    }
    refreshManagedRelayEnvironments();
    setLiveActivityStatus("disabled");
    if (updateResult.value) {
      Dialog.alert(
        gt`Some environments need an update`,
        gt`The device preference was saved. Update older environment servers to apply the setting there.`,
      );
    }
  }

  function reportPartialEnvironmentUpdate(error: unknown): boolean {
    if (!isLiveActivityEnvironmentUpdateError(error)) return false;
    refreshManagedRelayEnvironments();
    Dialog.alert(
      gt`Some environments were updated`,
      gt`The device setting was not saved. The new setting was applied to: ${{ environments: error.updatedEnvironments.join(", ") }}.`,
    );
    return true;
  }

  const handleLiveActivitiesChange = async (enabled: boolean) => {
    if (liveActivityWriteInFlight.current) return;
    if (!enabled) {
      liveActivityWriteInFlight.current = true;
      setLiveActivityStatus("linking");
      await disableLiveActivities();
      liveActivityWriteInFlight.current = false;
      return;
    }

    if (!isSignedIn) {
      promptSignIn();
      return;
    }

    liveActivityWriteInFlight.current = true;
    await linkEnvironments();
    liveActivityWriteInFlight.current = false;
  };

  return (
    <SettingsSection title={gt`${{ product: "Harpia Connect" }} push`}>
      <SettingsSwitchRow
        icon="cloud"
        label={gt`Cloud Push Notifications`}
        disabled={
          !agentAwarenessPlatform.supported ||
          !agentAwarenessPushAvailable ||
          notificationStatus === "checking" ||
          notificationStatus === "unsupported"
        }
        subtitle={agentAwarenessSubtitle}
        value={
          agentAwarenessPushAvailable && notificationStatus === "enabled" && notificationsReady
        }
        onValueChange={handleDeviceNotificationsChange}
      />
      <SettingsSwitchRow
        disabled={
          !agentAwarenessPlatform.supported ||
          !agentAwarenessPushAvailable ||
          !isLoaded ||
          liveActivityStatus === "checking" ||
          liveActivityStatus === "linking"
        }
        icon="bolt.circle"
        label={
          Platform.OS === "android"
            ? supportsAndroidLiveUpdateSettings()
              ? gt`Cloud Live Updates`
              : gt`Cloud Ongoing Activity`
            : gt`Live Activity Updates`
        }
        subtitle={agentAwarenessSubtitle}
        value={
          agentAwarenessPushAvailable &&
          (liveActivityStatus === "enabled" || liveActivityStatus === "linking") &&
          deviceRegistered
        }
        onValueChange={(enabled) => void handleLiveActivitiesChange(enabled)}
      />
      {canClearLiveActivitiesPreference &&
      (liveActivityStatus === "signed-out" ||
        (liveActivityStatus === "enabled" && !deviceRegistered)) ? (
        <SettingsRow
          icon="bolt.circle"
          label={gt`Turn off Live Activity preference`}
          onPress={() => void handleLiveActivitiesChange(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
