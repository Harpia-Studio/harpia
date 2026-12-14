import { BRAND_COLORS } from "@harpia/brand";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import Svg, { Defs, Line, Pattern, Rect } from "react-native-svg";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { HarpiaWordmark, HarpiaWordmarkLetters } from "./HarpiaWordmark";
import { AppText as Text } from "./ui/AppText";

const INTRO_MIN_HOLD_MS = 920;
const INTRO_EXIT_MS = 220;
const PROGRESS_TRACK_WIDTH = 152;
const MARK_SIZE = 128;

export function BootSplashIntro(props: { readonly ready: boolean }) {
  const gt = useGT();
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const { width, height } = useWindowDimensions();
  const reducedMotion = useReducedMotion();

  const [mounted, setMounted] = useState(true);
  const [minHoldDone, setMinHoldDone] = useState(false);

  const effectiveMinHoldDone = reducedMotion || minHoldDone;
  const isFinishing = props.ready && effectiveMinHoldDone;

  const overlayOpacity = useSharedValue(1);
  const overlayScale = useSharedValue(1);
  const gridOpacity = useSharedValue(reducedMotion ? 1 : 0);
  const axisScaleY = useSharedValue(reducedMotion ? 1 : 0);
  const crossScaleX = useSharedValue(reducedMotion ? 1 : 0);
  const markOpacity = useSharedValue(reducedMotion ? 1 : 0);
  const markScale = useSharedValue(reducedMotion ? 1 : 0.9);
  const wordmarkOpacity = useSharedValue(reducedMotion ? 1 : 0);
  const wordmarkTranslateY = useSharedValue(reducedMotion ? 0 : 8);
  const progressWidth = useSharedValue(reducedMotion ? PROGRESS_TRACK_WIDTH : 0);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- One-shot boot intro choreography driven by Reanimated and a minimum display timer.
  useEffect(() => {
    if (reducedMotion) return;
    const easeOut = Easing.bezier(0.23, 1, 0.32, 1);
    gridOpacity.set(withTiming(1, { duration: 360, easing: easeOut }));
    axisScaleY.set(withTiming(1, { duration: 420, easing: easeOut }));
    crossScaleX.set(withDelay(70, withTiming(1, { duration: 380, easing: easeOut })));
    markOpacity.set(withDelay(90, withTiming(1, { duration: 380, easing: easeOut })));
    markScale.set(withDelay(90, withTiming(1, { duration: 440, easing: easeOut })));
    wordmarkOpacity.set(withDelay(240, withTiming(1, { duration: 340, easing: easeOut })));
    wordmarkTranslateY.set(withDelay(240, withTiming(0, { duration: 340, easing: easeOut })));
    progressWidth.set(
      withDelay(140, withTiming(PROGRESS_TRACK_WIDTH * 0.72, { duration: 480, easing: easeOut })),
    );

    const timer = setTimeout(() => {
      setMinHoldDone(true);
    }, INTRO_MIN_HOLD_MS);
    return () => clearTimeout(timer);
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

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- Dismisses and unmounts the one-shot boot intro once the app and minimum reveal both finish.
  useEffect(() => {
    if (!isFinishing || reducedMotion) return;
    const easeOut = Easing.bezier(0.23, 1, 0.32, 1);
    progressWidth.set(withTiming(PROGRESS_TRACK_WIDTH, { duration: 140, easing: easeOut }));
    overlayOpacity.set(withDelay(80, withTiming(0, { duration: INTRO_EXIT_MS, easing: easeOut })));
    overlayScale.set(
      withDelay(80, withTiming(0.985, { duration: INTRO_EXIT_MS, easing: easeOut })),
    );
    const unmountTimer = setTimeout(
      () => {
        setMounted(false);
      },
      80 + INTRO_EXIT_MS + 30,
    );
    return () => clearTimeout(unmountTimer);
  }, [isFinishing, overlayOpacity, overlayScale, progressWidth, reducedMotion]);

  const containerStyle = useAnimatedStyle(() => ({
    opacity: overlayOpacity.get(),
    transform: [{ scale: overlayScale.get() }],
  }));

  const gridStyle = useAnimatedStyle(() => ({
    opacity: gridOpacity.get(),
  }));

  const axisStyle = useAnimatedStyle(() => ({
    transform: [{ scaleY: axisScaleY.get() }],
  }));

  const crossStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: crossScaleX.get() }],
  }));

  const markStyle = useAnimatedStyle(() => ({
    opacity: markOpacity.get(),
    transform: [{ scale: markScale.get() }],
  }));

  const wordmarkStyle = useAnimatedStyle(() => ({
    opacity: wordmarkOpacity.get(),
    transform: [{ translateY: wordmarkTranslateY.get() }],
  }));

  const progressFillStyle = useAnimatedStyle(() => ({
    width: progressWidth.get(),
  }));

  if (!mounted || (reducedMotion && props.ready)) return null;

  const screenBg = themeVariables["--color-screen"];
  const fgColor = themeVariables["--color-foreground"];
  const mutedColor = themeVariables["--color-foreground-muted"];
  const borderColor = themeVariables["--color-border"];
  const subtleColor = themeVariables["--color-subtle"];
  const gridOpacityStroke = themeAppearance === "dark" ? 0.16 : 0.24;
  const statusLabel = isFinishing ? gt`Ready` : gt`Connecting core...`;

  return (
    <Animated.View
      pointerEvents={isFinishing ? "none" : "auto"}
      style={[
        StyleSheet.absoluteFill,
        styles.overlay,
        { backgroundColor: screenBg },
        containerStyle,
      ]}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, gridStyle]}>
        <Svg width={width} height={height}>
          <Defs>
            <Pattern id="harpia-boot-grid" width="32" height="32" patternUnits="userSpaceOnUse">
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
          <Rect x="0" y="0" width={width} height={height} fill="url(#harpia-boot-grid)" />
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
          <HarpiaWordmarkLetters height={20} color={fgColor} />
        </Animated.View>

        <View style={styles.progressSection}>
          <View style={[styles.progressTrack, { backgroundColor: subtleColor }]}>
            <Animated.View
              style={[
                styles.progressFill,
                { backgroundColor: BRAND_COLORS.rustOrange },
                progressFillStyle,
              ]}
            />
          </View>
          <Text style={[styles.statusText, { color: mutedColor }]}>{statusLabel}</Text>
        </View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    zIndex: 100,
    alignItems: "center",
    justifyContent: "center",
  },
  center: {
    alignItems: "center",
    justifyContent: "center",
    gap: 20,
  },
  markFrame: {
    width: MARK_SIZE + 36,
    height: MARK_SIZE + 36,
    alignItems: "center",
    justifyContent: "center",
  },
  axisLine: {
    position: "absolute",
    width: 1,
    top: -16,
    bottom: -16,
  },
  crossLine: {
    position: "absolute",
    height: 1,
    left: -24,
    right: -24,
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
