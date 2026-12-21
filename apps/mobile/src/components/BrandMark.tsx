import Constants from "expo-constants";
import { msg, T, useMessages } from "gt-react-native";
import { View } from "react-native";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { AppText as Text } from "./ui/AppText";
import { HarpiaWordmark, HarpiaWordmarkLetters } from "./HarpiaWordmark";

const appVariant = Constants.expoConfig?.extra?.appVariant;
const DEFAULT_STAGE_LABEL =
  appVariant === "development"
    ? msg({ context: "app release stage badge" })`Dev`
    : appVariant === "preview"
      ? msg({ context: "app release stage badge" })`Preview`
      : null;

export function BrandMark(props: { readonly compact?: boolean; readonly stageLabel?: string }) {
  const m = useMessages();
  const { themeVariables } = useAppearancePreferences();
  const compact = props.compact ?? false;
  const iconSize = compact ? 32 : 44;
  const stageLabel = props.stageLabel ?? (DEFAULT_STAGE_LABEL ? m(DEFAULT_STAGE_LABEL) : null);

  return (
    <View className="flex-row items-center gap-3">
      <HarpiaWordmark height={iconSize} />
      <View className="gap-1">
        <View className="flex-row items-center gap-2">
          <HarpiaWordmarkLetters
            height={compact ? 14 : 17}
            color={themeVariables["--color-foreground"]}
          />
          {stageLabel ? (
            <View className="rounded-full bg-subtle px-2 py-1">
              <Text className="text-3xs font-harpia-bold tracking-[1.1px] uppercase text-foreground-muted">
                {stageLabel}
              </Text>
            </View>
          ) : null}
        </View>
        {!compact ? (
          <Text className="text-xs font-medium text-foreground-muted">
            <T>Mobile control surface for your live coding environments</T>
          </Text>
        ) : null}
      </View>
    </View>
  );
}
