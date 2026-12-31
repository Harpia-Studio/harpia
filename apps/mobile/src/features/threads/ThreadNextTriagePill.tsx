import { useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { Keyboard, Pressable, View } from "react-native";
import Animated, { FadeInDown, FadeOut, ReduceMotion } from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import {
  selectNextAttentionThread,
  type HomeAttentionItem,
  type HomeNeedsAttentionKind,
} from "../home/home-attention";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useThreadListNow } from "./use-thread-list-now";

const TRIAGE_KIND_STYLE: Readonly<
  Record<
    HomeNeedsAttentionKind,
    {
      readonly label: string | Msg;
      readonly icon: AppSymbolName;
      readonly textClassName: string;
      readonly iconTintClassName: string;
    }
  >
> = {
  approval: {
    label: msg({ context: "next triage pill label" })`Approval`,
    icon: "exclamationmark.shield",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    label: msg({ context: "next triage pill label" })`Question`,
    icon: "questionmark.bubble",
    textClassName: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    label: msg({ context: "next triage pill label" })`Request`,
    icon: "person.crop.circle",
    textClassName: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  failed: {
    label: msg({ context: "next triage pill label" })`Failed`,
    icon: "exclamationmark.circle",
    textClassName: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    label: msg({ context: "next triage pill label" })`Limited`,
    icon: "exclamationmark.circle",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  woke: {
    label: msg({ context: "next triage pill label" })`Woke`,
    icon: "alarm",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  done: {
    label: msg({ context: "next triage pill label" })`Done`,
    icon: "checkmark.circle",
    textClassName: "text-adaptive-emerald-700-300",
    iconTintClassName: "accent-adaptive-emerald-700-300",
  },
};

function useNextAttentionThread(currentThreadKey: string): {
  readonly next: HomeAttentionItem<HomeNeedsAttentionKind> | null;
  readonly remainingCount: number;
} {
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const now = useThreadListNow(threads);
  return selectNextAttentionThread(threads, currentThreadKey, now);
}

/**
 * In-thread triage continuity bar: once the current thread's approval/question is handled
 * (or while checking any thread), lets you jump straight to the next thread needing you in one tap.
 */
export function ThreadNextTriagePill(props: {
  readonly currentThreadKey: string;
  readonly hidden?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const { next, remainingCount } = useNextAttentionThread(props.currentThreadKey);

  if (props.hidden || next === null) return null;

  const meta = TRIAGE_KIND_STYLE[next.kind];
  const kindLabel = m(meta.label);

  return (
    <Animated.View
      entering={FadeInDown.duration(160).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(110).reduceMotion(ReduceMotion.System)}
      className="px-4 pb-2"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Next thread needing you: ${{ status: kindLabel }}, ${{ title: next.thread.title }}`}
        onPress={() => {
          void Haptics.selectionAsync();
          Keyboard.dismiss();
          selectDetail({
            name: "Thread",
            params: {
              environmentId: String(next.thread.environmentId),
              threadId: String(next.thread.id),
            },
          });
        }}
        className="min-h-11 android:min-h-12 flex-row items-center gap-2.5 rounded-full border border-border bg-card px-3.5 py-2 active:opacity-75"
      >
        <SymbolView
          name={meta.icon}
          size={15}
          tintColorClassName={meta.iconTintClassName}
          type="monochrome"
          weight="semibold"
        />
        <Text className={cn("shrink-0 text-xs font-harpia-bold", meta.textClassName)}>
          {remainingCount > 1
            ? gt`Next (${{ count: remainingCount }}) · ${{ status: kindLabel }}`
            : gt`Next · ${{ status: kindLabel }}`}
        </Text>
        <Text
          className="min-w-0 flex-1 text-xs font-harpia-medium text-foreground"
          numberOfLines={1}
        >
          {next.thread.title}
        </Text>
        <View className="shrink-0">
          <SymbolView name="arrow.right" size={14} tintColorClassName="accent-icon-muted" />
        </View>
      </Pressable>
    </Animated.View>
  );
}
