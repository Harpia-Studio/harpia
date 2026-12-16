import { BRAND_COLORS } from "@harpia/brand";
import { useEffect } from "react";
import { StatusBar, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, Line, Pattern, Rect } from "react-native-svg";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { HarpiaWordmark, HarpiaWordmarkLetters } from "./HarpiaWordmark";
import { AppText as Text } from "./ui/AppText";

const PROGRESS_TRACK_WIDTH = 140;
const MARK_SIZE = 96;

export function LoadingScreen(props: {
  readonly message: string;
  readonly embedded?: boolean;
  readonly messagePlacement?: "above-spinner" | "below-spinner";
}) {
  const { themeAppearance: colorScheme, themeVariables } = useAppearancePreferences();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  const messagePlacement = props.messagePlacement ?? "below-spinner";

  const gridOpacity = useSharedValue(reducedMotion ? 1 : 0);
  const axisScaleY = useSharedValue(reducedMotion ? 1 : 0);
  const crossScaleX = useSharedValue(reducedMotion ? 1 : 0);
  const markOpacity = useSharedValue(reducedMotion ? 1 : 0);
  const markScale = useSharedValue(reducedMotion ? 1 : 0.92);
  const wordmarkOpacity = useSharedValue(reducedMotion ? 1 : 0);
  const wordmarkTranslateY = useSharedValue(reducedMotion ? 0 : 6);
  const progressWidth = useSharedValue(PROGRESS_TRACK_WIDTH * (reducedMotion ? 0.72 : 0));

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- One-shot CAD blueprint reveal matching desktop boot splash via Reanimated.
  useEffect(() => {
    if (reducedMotion) return;
    const easeOut = Easing.bezier(0.23, 1, 0.32, 1);
    gridOpacity.set(withTiming(1, { duration: 320, easing: easeOut }));
    axisScaleY.set(withTiming(1, { duration: 360, easing: easeOut }));
    crossScaleX.set(withDelay(60, withTiming(1, { duration: 340, easing: easeOut })));
    markOpacity.set(withDelay(70, withTiming(1, { duration: 320, easing: easeOut })));
    markScale.set(withDelay(70, withTiming(1, { duration: 380, easing: easeOut })));
    wordmarkOpacity.set(withDelay(180, withTiming(1, { duration: 300, easing: easeOut })));
    wordmarkTranslateY.set(withDelay(180, withTiming(0, { duration: 300, easing: easeOut })));
    progressWidth.set(
      withDelay(120, withTiming(PROGRESS_TRACK_WIDTH * 0.78, { duration: 520, easing: easeOut })),
    );
  }, [
    axisScaleY,
    crossScaleX,
    gridOpacity,
    markOpacity,
    markScale,
    progressWidth,
    reducedMotion,
    wordmarkOpacity,
    wordmarkTranslateY,
  ]);

  const gridStyle = useAnimatedStyle(() => ({ opacity: gridOpacity.get() }));
  const axisStyle = useAnimatedStyle(() => ({ transform: [{ scaleY: axisScaleY.get() }] }));
  const crossStyle = useAnimatedStyle(() => ({ transform: [{ scaleX: crossScaleX.get() }] }));
  const markStyle = useAnimatedStyle(() => ({
    opacity: markOpacity.get(),
    transform: [{ scale: markScale.get() }],
  }));
  const wordmarkStyle = useAnimatedStyle(() => ({
    opacity: wordmarkOpacity.get(),
    transform: [{ translateY: wordmarkTranslateY.get() }],
  }));
  const progressFillStyle = useAnimatedStyle(() => ({ width: progressWidth.get() }));

  const fgColor = themeVariables["--color-foreground"];
  const mutedColor = themeVariables["--color-foreground-muted"];
  const borderColor = themeVariables["--color-border"];
  const subtleColor = themeVariables["--color-subtle"];
  const gridOpacityStroke = colorScheme === "dark" ? 0.14 : 0.22;

  return (
    <View
      className={props.embedded ? "flex-1 overflow-hidden" : "flex-1 overflow-hidden bg-screen"}
      style={{ paddingTop: props.embedded ? 0 : insets.top }}
    >
      <StatusBar barStyle={colorScheme === "dark" ? "light-content" : "dark-content"} />
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, gridStyle]}>
        <Svg width={width} height={height}>
          <Defs>
            <Pattern id="harpia-loading-grid" width="32" height="32" patternUnits="userSpaceOnUse">
              <Line
                x1="0"
                y1="0"
                x2="32"
                y2="0"
                stroke={borderColor}
                strokeWidth="1"
                strokeOpacity={gridOpacityStroke}
              />
              <Line
                x1="0"
                y1="0"
                x2="0"
                y2="32"
                stroke={borderColor}
                strokeWidth="1"
                strokeOpacity={gridOpacityStroke}
              />
            </Pattern>
          </Defs>
          <Rect x="0" y="0" width={width} height={height} fill="url(#harpia-loading-grid)" />
        </Svg>
      </Animated.View>

      <View style={styles.center}>
        <View style={styles.markFrame}>
          <Animated.View
            pointerEvents="none"
            style={[
              styles.axisLine,
              { backgroundColor: BRAND_COLORS.rustOrange, opacity: 0.42 },
              axisStyle,
            ]}
          />
          <Animated.View
            pointerEvents="none"
            style={[styles.crossLine, { backgroundColor: borderColor, opacity: 0.7 }, crossStyle]}
          />
          <Animated.View style={markStyle}>
            <HarpiaWordmark height={MARK_SIZE} />
          </Animated.View>
        </View>

        <Animated.View style={[styles.wordmarkWrap, wordmarkStyle]}>
          <HarpiaWordmarkLetters height={17} color={fgColor} />
        </Animated.View>

        <View style={styles.progressSection}>
          {messagePlacement === "above-spinner" ? (
            <Text style={[styles.statusText, { color: mutedColor }]}>{props.message}</Text>
          ) : null}
          <View style={[styles.progressTrack, { backgroundColor: subtleColor }]}>
            <Animated.View
              style={[
                styles.progressFill,
                { backgroundColor: BRAND_COLORS.rustOrange },
                progressFillStyle,
              ]}
            />
          </View>
          {messagePlacement === "below-spinner" ? (
            <Text style={[styles.statusText, { color: mutedColor }]}>{props.message}</Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
    paddingHorizontal: 24,
  },
  markFrame: {
    width: MARK_SIZE + 28,
    height: MARK_SIZE + 28,
    alignItems: "center",
    justifyContent: "center",
  },
  axisLine: {
    position: "absolute",
    width: 1,
    top: -14,
    bottom: -14,
  },
  crossLine: {
    position: "absolute",
    height: 1,
    left: -20,
    right: -20,
  },
  wordmarkWrap: {
    alignItems: "center",
    justifyContent: "center",
  },
  progressSection: {
    alignItems: "center",
    gap: 10,
    marginTop: 4,
  },
  progressTrack: {
    width: PROGRESS_TRACK_WIDTH,
    height: 2,
    borderRadius: 1,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 1,
  },
  statusText: {
    fontSize: 11,
    letterSpacing: 0.8,
    textTransform: "uppercase",
  },
});
