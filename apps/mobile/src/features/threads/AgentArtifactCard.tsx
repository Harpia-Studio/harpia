import type { AgentArtifactCardData } from "@harpia/shared/agentArtifact";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export function AgentArtifactCard(props: { readonly artifact: AgentArtifactCardData }) {
  const { artifact } = props;
  const gt = useGT();
  const [previewExpanded, setPreviewExpanded] = useState(false);

  const isFailed = artifact.state === "failed";
  const badgeClasses = isFailed
    ? { container: "bg-danger", text: "text-danger-foreground" }
    : artifact.requestFeedback
      ? { container: "bg-inline-skill-background", text: "text-inline-skill-foreground" }
      : { container: "bg-subtle", text: "text-foreground-secondary" };

  return (
    <View
      accessibilityLabel={gt`Artifact: ${{ fileName: artifact.fileName }}`}
      className="mb-2 overflow-hidden rounded-xl border border-border bg-card"
    >
      <View className="gap-1.5 px-3 py-2.5">
        <View className="flex-row items-center gap-2">
          <SymbolView
            name={isFailed ? "exclamationmark.triangle" : "doc.text"}
            size={14}
            tintColorClassName={isFailed ? "accent-danger-foreground" : "accent-primary-text"}
          />
          <Text
            numberOfLines={1}
            className="min-w-0 flex-1 font-harpia-semibold text-xs text-foreground"
          >
            {artifact.fileName}
          </Text>
          <View className={`rounded-full px-2 py-0.5 ${badgeClasses.container}`}>
            <Text className={`font-harpia-medium text-2xs ${badgeClasses.text}`}>
              {isFailed ? (
                <T>Failed</T>
              ) : artifact.requestFeedback ? (
                <T>Review requested</T>
              ) : (
                <T>Artifact</T>
              )}
            </Text>
          </View>
        </View>

        <Text className="text-xs leading-4 text-foreground-secondary">{artifact.summary}</Text>

        {artifact.errorMessage ? (
          <View className="rounded-lg border border-danger-border bg-danger px-2.5 py-1.5">
            <Text className="text-2xs text-danger-foreground">{artifact.errorMessage}</Text>
          </View>
        ) : null}
      </View>

      {artifact.contentPreview ? (
        <View className="border-t border-border-subtle">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: previewExpanded }}
            onPress={() => setPreviewExpanded((prev) => !prev)}
            className="flex-row items-center justify-between px-3 py-2 active:bg-subtle"
          >
            <Text className="font-harpia-medium text-2xs text-foreground-secondary">
              {previewExpanded ? <T>Hide preview</T> : <T>Preview content</T>}
            </Text>
            <SymbolView
              name={previewExpanded ? "chevron.up" : "chevron.down"}
              size={11}
              tintColorClassName="accent-chevron"
            />
          </Pressable>

          {previewExpanded ? (
            <ScrollView
              nestedScrollEnabled
              className="max-h-60 border-t border-border-subtle bg-subtle/50 px-3 py-2"
            >
              <Text selectable className="font-mono text-2xs leading-4 text-foreground-secondary">
                {artifact.contentPreview}
              </Text>
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
