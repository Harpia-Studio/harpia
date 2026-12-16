import type { AgentArtifactCardData } from "@harpia/shared/agentArtifact";
import { themeColorWithAlpha } from "@harpia/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function AgentArtifactCard(props: { readonly artifact: AgentArtifactCardData }) {
  const { artifact } = props;
  const theme = useTheme();
  const m = useMessages();
  const [previewExpanded, setPreviewExpanded] = useState(false);

  const isFailed = artifact.state === "failed";
  const badgeColors = isFailed
    ? { background: theme.dangerBackground, color: theme.danger }
    : artifact.requestFeedback
      ? { background: themeColorWithAlpha(theme.primary, 0.15), color: theme.primaryText }
      : { background: theme.subtle, color: theme.secondary };

  const badgeLabel = isFailed
    ? m(msg({ context: "artifact status" })`Failed`)
    : artifact.requestFeedback
      ? m(msg("Review requested"))
      : m(msg("Artifact"));

  return (
    <View
      layout={{ marginBottom: 8, borderWidth: 1, overflow: "hidden" }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: 12,
      }}
    >
      <View
        layout={{
          gap: 6,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon
            name={isFailed ? "exclamationmark.triangle" : "doc.text"}
            size={14}
            color={isFailed ? theme.danger : theme.primaryText}
          />
          <Text
            fontSize={12}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            ellipsizeMode="tail"
            layout={{ flex: 1 }}
            iosRenderer="label"
          >
            {artifact.fileName}
          </Text>
          <View
            layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
            style={{ background: badgeColors.background, cornerRadius: 999 }}
          >
            <Text fontSize={11} fontWeight="medium" color={badgeColors.color} iosRenderer="label">
              {badgeLabel}
            </Text>
          </View>
        </View>

        <Text fontSize={12} lineHeight={17} color={theme.secondary} numberOfLines={0}>
          {artifact.summary}
        </Text>

        {artifact.errorMessage ? (
          <View
            layout={{
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 6,
              paddingBottom: 6,
              borderWidth: 1,
            }}
            style={{
              background: theme.dangerBackground,
              borderColor: theme.dangerBorder,
              cornerRadius: 8,
            }}
          >
            <Text fontSize={11} color={theme.danger} numberOfLines={0}>
              {artifact.errorMessage}
            </Text>
          </View>
        ) : null}
      </View>

      {artifact.contentPreview ? (
        <View>
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <Pressable
            onPress={() => setPreviewExpanded((prev) => !prev)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 8,
              paddingBottom: 8,
            }}
          >
            <Text fontSize={11} fontWeight="medium" color={theme.secondary} iosRenderer="label">
              {previewExpanded ? m(msg("Hide preview")) : m(msg("Preview content"))}
            </Text>
            <Icon
              name={previewExpanded ? "chevron.up" : "chevron.down"}
              size={11}
              color={theme.chevron}
            />
          </Pressable>

          {previewExpanded ? (
            <View>
              <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
              <ScrollView
                contentInsetAdjustmentBehavior="never"
                isNestedScrollingEnabled
                layout={{ flex: undefined, maxHeight: 220 }}
                style={{ background: theme.codeBackground }}
              >
                <ScrollViewContent
                  layout={{
                    paddingLeft: 12,
                    paddingRight: 12,
                    paddingTop: 8,
                    paddingBottom: 8,
                  }}
                >
                  <Text
                    font={monoFont}
                    fontSize={11}
                    lineHeight={16}
                    color={theme.secondary}
                    numberOfLines={0}
                  >
                    {artifact.contentPreview}
                  </Text>
                </ScrollViewContent>
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
