import { Button } from "../../components/ui/Button";
import { QuestionAttachments } from "./QuestionAttachments";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@harpia/contracts";
import type { ThreadUserInputQuestion } from "@harpia/client-runtime/state/thread-requests";
import {
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@harpia/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { T, useGT, plural, part } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import {
  I18nManager,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  Text as RNText,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type DerivedValue,
  type SharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { useLiveThreadLinkLabels } from "../../state/entities";
import {
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
} from "@harpia/client-runtime/state/pending-user-input";
import type { PendingUserInput } from "@harpia/client-runtime/work-log/thread-feed";
import {
  derivePendingUserInputStepState,
  shouldAutoAdvancePendingUserInputOption,
} from "./pendingUserInputStepper";

const AUTO_ADVANCE_DELAY_MS = 180;

const TABULAR_COUNTER_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "600" as const,
  fontVariant: ["tabular-nums" as const],
};

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  readonly maxHeight: DerivedValue<number>;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onStopThread?: () => void;
  readonly cardProgress: SharedValue<number>;
  readonly cardCoverage: SharedValue<number>;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => boolean;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: () => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(props.workspaceRoot, link.path);
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path,
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const requestId = props.pendingUserInput.requestId;
  const questions = props.pendingUserInput.questions;
  const count = questions.length;
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === requestId;
  const responseDisabled = !canRespond || isResponding;
  const setDirection = markdownProseDirection(
    questions
      .flatMap((question) => [
        question.header,
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ])
      .join(" "),
  );

  const [stepState, setStepState] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly index: number;
  }>({ requestId, index: 0 });
  const requestedIndex = stepState.requestId === requestId ? stepState.index : 0;
  const step = derivePendingUserInputStepState(questions, props.drafts, requestedIndex);
  const activeQuestion = step.activeQuestion;
  const activeDraft = activeQuestion ? props.drafts[activeQuestion.id] : undefined;

  const scrollViewRef = useRef<ScrollViewInstance>(null);
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearAutoAdvance = () => {
    if (autoAdvanceTimerRef.current !== null) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears the single-choice auto-advance timer when the question changes, the card collapses, input disables, or the card unmounts
  useEffect(() => {
    const clear = () => {
      if (autoAdvanceTimerRef.current !== null) {
        clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
    if (props.collapsed || responseDisabled || activeQuestion?.id === undefined || !requestId) {
      clear();
    }
    return clear;
  }, [requestId, activeQuestion?.id, props.collapsed, responseDisabled]);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- resets scroll position post-commit when switching questions or requests
  useEffect(() => {
    if (!requestId || activeQuestion?.id === undefined) return;
    scrollViewRef.current?.scrollTo({ y: 0, animated: false });
  }, [requestId, activeQuestion?.id]);

  const goToStep = (nextIndex: number) => {
    if (count <= 1 || isResponding) return;
    clearAutoAdvance();
    const clamped = Math.max(0, Math.min(nextIndex, count - 1));
    if (clamped !== step.activeIndex) {
      Keyboard.dismiss();
      void Haptics.selectionAsync();
      setStepState({ requestId, index: clamped });
    }
  };

  const handleSelectOption = (question: ThreadUserInputQuestion, optionValue: string) => {
    if (responseDisabled) return;
    clearAutoAdvance();
    if (!props.onSelectOption(requestId, question, optionValue)) return;
    void Haptics.selectionAsync();
    if (
      shouldAutoAdvancePendingUserInputOption({
        questionCount: count,
        activeIndex: step.activeIndex,
        multiSelect: question.multiSelect === true,
      })
    ) {
      const targetIndex = step.activeIndex + 1;
      autoAdvanceTimerRef.current = setTimeout(() => {
        autoAdvanceTimerRef.current = null;
        Keyboard.dismiss();
        setStepState({ requestId, index: targetIndex });
      }, AUTO_ADVANCE_DELAY_MS);
    }
  };

  const { cardCoverage, cardProgress, maxHeight } = props;
  const barHeightRef = useRef(0);
  const cardHeightRef = useRef(0);
  const cardHeight = useSharedValue(0);
  const notifyCoverage = () => {
    // The card resizes with the keyboard every frame, so easing each sample would leave the
    // feed inset and floating controls trailing it.
    cardCoverage.set(Math.max(0, cardHeightRef.current - barHeightRef.current));
  };
  const handleBarLayout = (event: LayoutChangeEvent) => {
    barHeightRef.current = event.nativeEvent.layout.height;
    notifyCoverage();
  };
  const handleCardLayout = (event: LayoutChangeEvent) => {
    cardHeightRef.current = event.nativeEvent.layout.height;
    cardHeight.set(event.nativeEvent.layout.height);
    notifyCoverage();
  };
  const cardAnimatedStyle = useAnimatedStyle(() => {
    const progress = cardProgress.value;
    const travel = Platform.OS === "android" ? cardCoverage.value : cardHeight.value;
    return {
      maxHeight: maxHeight.value,
      opacity:
        Platform.OS === "android"
          ? Math.min(1, (progress * cardHeight.value) / Math.max(1, cardHeight.value - travel))
          : 1,
      transform: [{ translateY: (1 - progress) * travel }],
    };
  });
  // Android hit-tests inside the parent; its height is also the space the card takes below the feed.
  const androidBoundsStyle = useAnimatedStyle(() => ({
    paddingTop: cardCoverage.value * cardProgress.value,
  }));
  const overlayHeightStyle = useAnimatedStyle(() => ({ height: maxHeight.value }));

  const rawHeaderTopic = activeQuestion?.header.trim() ?? "";
  const isDefaultQuestionHeader = /^question(?:\s+\d+)?$/i.test(rawHeaderTopic);
  const headerTopic =
    activeQuestion &&
    rawHeaderTopic.length > 0 &&
    !isDefaultQuestionHeader &&
    rawHeaderTopic !== activeQuestion.question.trim()
      ? rawHeaderTopic
      : gt({ context: "heading of a question the agent asks" })`Question`;
  const previousChevron = I18nManager.isRTL ? "chevron.right" : "chevron.left";
  const nextChevron = I18nManager.isRTL ? "chevron.left" : "chevron.right";

  const stopButton = (compact: boolean) =>
    props.onStopThread ? (
      <ControlPill
        accessibilityLabel={gt({ context: "verb, stops the thread" })`Stop`}
        icon="stop.fill"
        iconNode={
          compact ? (
            <SymbolView name="stop.fill" size={13} tintColorClassName="accent-danger-foreground" />
          ) : undefined
        }
        variant="danger"
        className={compact ? "bg-transparent" : undefined}
        disabled={!props.canOperateThread}
        onPress={props.onStopThread}
      />
    ) : null;

  const primaryAction = (() => {
    if (!step.isLastQuestion) {
      return (
        <Button
          label={gt({ context: "button that goes to the next question" })`Next`}
          fullWidth
          tone={step.isActiveAnswered ? "primary" : "secondary"}
          disabled={isResponding}
          onPress={() => goToStep(step.activeIndex + 1)}
        />
      );
    }
    if (
      props.answers === null &&
      step.isActiveSatisfied &&
      step.firstUnansweredIndex !== null &&
      step.firstUnansweredIndex !== step.activeIndex
    ) {
      const targetIndex = step.firstUnansweredIndex;
      return (
        <Button
          label={gt`Answer question ${{ number: targetIndex + 1 }}`}
          fullWidth
          tone="secondary"
          disabled={isResponding}
          onPress={() => goToStep(targetIndex)}
        />
      );
    }
    return (
      <Button
        label={count === 1 ? gt`Submit answer` : gt`Submit answers`}
        fullWidth
        tone={props.answers ? "primary" : "secondary"}
        disabled={!props.canOperateThread || responseDisabled || props.answers === null}
        onPress={() => {
          clearAutoAdvance();
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          void props.onSubmit();
        }}
      />
    );
  })();

  const bar = (
    <View
      onLayout={handleBarLayout}
      pointerEvents={props.collapsed ? "auto" : "none"}
      accessibilityElementsHidden={!props.collapsed}
      importantForAccessibility={props.collapsed ? "auto" : "no-hide-descendants"}
      className="flex-row items-center justify-center gap-2"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${plural(
          { count },
          {
            one: part`Expand user input, ${{ count }} question`,
            other: part`Expand user input, ${{ count }} questions`,
          },
        )}`}
        onPress={props.onToggleCollapsed}
        className="min-h-[44px] shrink justify-center active:opacity-70"
      >
        <Chip
          glass
          colorScheme={colorScheme}
          label={gt`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}`}
          trailingIcon="chevron.up"
        />
      </Pressable>
      {stopButton(true)}
    </View>
  );

  const card = (
    <Animated.View
      onLayout={handleCardLayout}
      pointerEvents={props.collapsed ? "none" : "auto"}
      accessibilityElementsHidden={props.collapsed}
      importantForAccessibility={props.collapsed ? "no-hide-descendants" : "auto"}
      className="overflow-hidden gap-2.5 rounded-[20px] border border-border bg-card-alt p-4"
      style={cardAnimatedStyle}
    >
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="questionmark.bubble"
          size={16}
          tintColorClassName="accent-primary-text"
          type="monochrome"
          weight="semibold"
        />
        <Text
          textRole="footnote"
          className="min-w-0 flex-1 font-harpia-semibold text-foreground-secondary"
          numberOfLines={1}
          style={proseDirectionStyle(headerTopic, setDirection)}
        >
          {headerTopic}
        </Text>
        {count > 1 ? (
          <View className="flex-row items-center gap-1">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Previous question`}
              disabled={isResponding || step.activeIndex === 0}
              hitSlop={4}
              onPress={() => goToStep(step.activeIndex - 1)}
              className={cn(
                "size-9 items-center justify-center rounded-full bg-subtle active:opacity-70",
                (isResponding || step.activeIndex === 0) && "opacity-35",
              )}
            >
              <SymbolView name={previousChevron} size={14} tintColorClassName="accent-foreground" />
            </Pressable>
            <RNText
              accessibilityLabel={gt`Question ${{ current: step.activeIndex + 1 }} of ${{ total: count }}`}
              accessibilityLiveRegion="polite"
              style={TABULAR_COUNTER_STYLE}
              className="min-w-[34px] text-center text-xs text-foreground-secondary"
            >
              {`${step.activeIndex + 1}/${count}`}
            </RNText>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Next question`}
              disabled={isResponding || step.activeIndex >= count - 1}
              hitSlop={4}
              onPress={() => goToStep(step.activeIndex + 1)}
              className={cn(
                "size-9 items-center justify-center rounded-full bg-subtle active:opacity-70",
                (isResponding || step.activeIndex >= count - 1) && "opacity-35",
              )}
            >
              <SymbolView name={nextChevron} size={14} tintColorClassName="accent-foreground" />
            </Pressable>
          </View>
        ) : null}
      </View>

      {count > 1 ? (
        <View className="flex-row items-center gap-1.5">
          {questions.map((question, index) => {
            const answered = step.answeredFlags[index] === true;
            const isCurrent = index === step.activeIndex;
            return (
              <Pressable
                key={question.id}
                accessibilityRole="button"
                accessibilityLabel={gt`Question ${{ current: index + 1 }} of ${{ total: count }}`}
                accessibilityState={{ selected: isCurrent, disabled: isResponding }}
                disabled={isResponding}
                hitSlop={{ top: 12, bottom: 12, left: 2, right: 2 }}
                onPress={() => goToStep(index)}
                className="flex-1 py-0.5"
              >
                <View
                  className={cn(
                    "h-1.5 rounded-full",
                    isCurrent ? "bg-primary" : answered ? "bg-primary/45" : "bg-border",
                  )}
                />
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView
        ref={scrollViewRef}
        bounces={false}
        className="min-h-0"
        contentContainerClassName="gap-2.5 pb-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flexShrink: 1 }}
      >
        {!canRespond ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        ) : null}
        {activeQuestion ? (
          <View key={activeQuestion.id} className="gap-2 pt-0.5">
            <QuestionText
              markdown={activeQuestion.question}
              environmentId={props.environmentId}
              threadId={props.threadId}
              workspaceRoot={props.workspaceRoot}
              setDirection={setDirection}
              preserveSoftBreaks
            />
            {activeQuestion.multiSelect ? (
              <Text textRole="footnote" className="text-foreground-secondary">
                <T>Select all that apply</T>
              </Text>
            ) : null}
            {activeQuestion.options.length > 0 ? (
              <ListSection>
                {activeQuestion.options.map((option, index) => {
                  const optionValue = option.value ?? option.label.trim();
                  const selected = isPendingUserInputOptionSelected(
                    activeQuestion,
                    activeDraft,
                    optionValue,
                  );
                  const description =
                    option.description !== option.label ? option.description : undefined;
                  return (
                    <View
                      key={optionValue}
                      className={index > 0 ? "border-t border-border-subtle" : undefined}
                    >
                      <Pressable
                        accessibilityRole={activeQuestion.multiSelect ? "checkbox" : "radio"}
                        accessibilityState={{ checked: selected, disabled: responseDisabled }}
                        disabled={responseDisabled}
                        className={cn(
                          "min-h-14 flex-row items-center gap-3 px-3.5 py-3 active:bg-subtle",
                          selected && "bg-row-hover",
                          responseDisabled && "opacity-45",
                        )}
                        onPress={() => handleSelectOption(activeQuestion, optionValue)}
                      >
                        {index < 9 ? (
                          <View
                            accessibilityElementsHidden
                            importantForAccessibility="no-hide-descendants"
                            className={cn(
                              "size-6 shrink-0 items-center justify-center rounded-md",
                              selected ? "bg-primary" : "border border-border-subtle bg-subtle",
                            )}
                          >
                            <RNText
                              style={TABULAR_COUNTER_STYLE}
                              className={cn(
                                "text-xs",
                                selected ? "text-primary-foreground" : "text-foreground-secondary",
                              )}
                            >
                              {index + 1}
                            </RNText>
                          </View>
                        ) : null}
                        <View className="min-w-0 flex-1 gap-0.5">
                          <Text
                            textRole="body"
                            className={selected ? "font-harpia-semibold" : undefined}
                            style={proseDirectionStyle(option.label, setDirection)}
                          >
                            {option.label}
                          </Text>
                          {description ? (
                            <Text
                              textRole="footnote"
                              className="text-foreground-secondary"
                              style={proseDirectionStyle(description, setDirection)}
                            >
                              {description}
                            </Text>
                          ) : null}
                        </View>
                        <View
                          accessibilityElementsHidden
                          importantForAccessibility="no-hide-descendants"
                          className="size-6 shrink-0 items-center justify-center"
                        >
                          {activeQuestion.multiSelect ? (
                            <View
                              className={cn(
                                "size-5 items-center justify-center rounded-[6px] border",
                                selected
                                  ? "border-primary bg-primary"
                                  : "border-input-border bg-transparent",
                              )}
                            >
                              {selected ? (
                                <SymbolView
                                  name="checkmark"
                                  size={13}
                                  tintColorClassName="accent-primary-foreground"
                                  type="monochrome"
                                  weight="semibold"
                                />
                              ) : null}
                            </View>
                          ) : selected ? (
                            <SymbolView
                              name="checkmark"
                              size={18}
                              tintColorClassName="accent-primary-text"
                              type="monochrome"
                              weight="semibold"
                            />
                          ) : null}
                        </View>
                      </Pressable>
                      {option.preview ? (
                        <View className="px-4 pb-3">
                          <QuestionText
                            markdown={option.preview}
                            environmentId={props.environmentId}
                            threadId={props.threadId}
                            workspaceRoot={props.workspaceRoot}
                            setDirection={setDirection}
                            preserveSoftBreaks
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </ListSection>
            ) : null}
            {activeQuestion.allowCustomAnswer !== false ? (
              <QuestionAttachments
                key={`${requestId}:${activeQuestion.id}`}
                requestId={requestId}
                question={activeQuestion}
                questions={questions}
                disabled={responseDisabled}
                value={activeDraft?.customAnswer ?? ""}
                onChangeText={(value) => {
                  clearAutoAdvance();
                  props.onChangeCustomAnswer(requestId, activeQuestion.id, value);
                }}
                onInputFocusChange={(focused) => {
                  if (focused) clearAutoAdvance();
                  props.onInputFocusChange?.(focused);
                }}
              />
            ) : null}
          </View>
        ) : null}
      </ScrollView>
      <View className="flex-row items-center gap-3">
        <ControlPill
          accessibilityLabel={gt`Collapse user input`}
          icon="chevron.down"
          onPress={() => {
            clearAutoAdvance();
            props.onToggleCollapsed();
          }}
        />
        <View className="min-w-0 flex-1">{primaryAction}</View>
        {stopButton(false)}
      </View>
      {props.pendingUserInput.dismissible ? (
        <Button
          label={gt`Dismiss without answering`}
          tone="text"
          disabled={isResponding}
          onPress={() => {
            clearAutoAdvance();
            void props.onDismiss();
          }}
        />
      ) : null}
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-tertiary">
          <T>This connection cannot submit answers.</T>
        </Text>
      ) : null}
    </Animated.View>
  );
  return (
    <Animated.View
      className="relative"
      style={Platform.OS === "android" ? androidBoundsStyle : undefined}
      onLayout={props.onLayout}
    >
      {bar}
      <Animated.View
        pointerEvents={props.collapsed ? "none" : "box-none"}
        className="absolute inset-x-0 bottom-0 justify-end overflow-hidden"
        style={overlayHeightStyle}
      >
        {card}
      </Animated.View>
    </Animated.View>
  );
}
