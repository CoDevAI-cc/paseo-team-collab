import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, Platform, StyleSheet, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";

function ensureWebGlobal(): void {
  if (Platform.OS === "web" && !Reflect.has(globalThis, "global")) {
    Reflect.set(globalThis, "global", globalThis);
  }
}

ensureWebGlobal();

interface WebMediaQueryListLike {
  matches: boolean;
  addEventListener?: (type: string, listener: (event: { matches: boolean }) => void) => void;
  removeEventListener?: (type: string, listener: (event: { matches: boolean }) => void) => void;
}

function getWebReducedMotionMediaQuery(): WebMediaQueryListLike | null {
  const win = (
    globalThis as {
      window?: {
        matchMedia?: (query: string) => WebMediaQueryListLike;
      };
    }
  ).window;
  try {
    return win?.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
  } catch {
    return null;
  }
}

export function useReduceMotion(): boolean {
  const [reduceMotion, setReduceMotion] = useState<boolean>(() => {
    if (Platform.OS === "web") {
      return Boolean(getWebReducedMotionMediaQuery()?.matches);
    }
    // Hold native motion off until AccessibilityInfo.isReduceMotionEnabled() resolves
    // so reduced-motion users never receive an initial Animated.loop frame.
    return true;
  });

  useEffect(() => {
    let active = true;

    if (Platform.OS === "web") {
      const mql = getWebReducedMotionMediaQuery();
      if (!mql) {
        setReduceMotion(false);
        return;
      }
      setReduceMotion(Boolean(mql.matches));
      const handleChange = (event: { matches: boolean }) => {
        if (active) {
          setReduceMotion(Boolean(event.matches));
        }
      };
      mql.addEventListener?.("change", handleChange);
      return () => {
        active = false;
        mql.removeEventListener?.("change", handleChange);
      };
    }

    if (typeof AccessibilityInfo?.isReduceMotionEnabled !== "function") {
      setReduceMotion(false);
    } else {
      try {
        const result = AccessibilityInfo.isReduceMotionEnabled();
        if (result && typeof (result as Promise<boolean>).then === "function") {
          void (result as Promise<boolean>)
            .then((enabled) => {
              if (active) {
                setReduceMotion(Boolean(enabled));
              }
            })
            .catch(() => {
              if (active) {
                setReduceMotion(false);
              }
            });
        } else {
          setReduceMotion(Boolean(result));
        }
      } catch {
        setReduceMotion(false);
      }
    }

    let subscription: { remove?: () => void } | undefined;
    try {
      subscription = AccessibilityInfo?.addEventListener?.("reduceMotionChanged", (enabled) => {
        if (active) {
          setReduceMotion(Boolean(enabled));
        }
      });
    } catch {
      subscription = undefined;
    }

    return () => {
      active = false;
      subscription?.remove?.();
    };
  }, []);

  return reduceMotion;
}

interface SharedLoopEntry {
  value: Animated.Value;
  activeCount: number;
  loop: Animated.CompositeAnimation | null;
}

const sharedLoops = new Map<string, SharedLoopEntry>();

function getOrCreateSharedLoop(loopKey: string): SharedLoopEntry {
  let entry = sharedLoops.get(loopKey);
  if (!entry) {
    entry = {
      value: new Animated.Value(0),
      activeCount: 0,
      loop: null,
    };
    sharedLoops.set(loopKey, entry);
  }
  return entry;
}

export function useSharedLoop(
  kind: string,
  on: boolean,
  duration = 900,
  rest = 0,
  easing: (value: number) => number = Easing.linear,
): Animated.Value {
  const loopKey = `${kind}:${duration}:${rest}`;
  const entry = getOrCreateSharedLoop(loopKey);

  useEffect(() => {
    if (!on) {
      return;
    }

    entry.activeCount += 1;
    if (entry.activeCount === 1 && entry.loop === null) {
      ensureWebGlobal();
      entry.value.setValue(0);
      const timing = Animated.timing(entry.value, {
        toValue: 1,
        duration,
        easing,
        useNativeDriver: Platform.OS !== "web",
      });
      const body = rest > 0 ? Animated.sequence([timing, Animated.delay(rest)]) : timing;
      const loop = Animated.loop(body);
      entry.loop = loop;
      loop.start();
    }

    return () => {
      entry.activeCount = Math.max(0, entry.activeCount - 1);
      if (entry.activeCount === 0 && entry.loop !== null) {
        ensureWebGlobal();
        entry.loop.stop();
        entry.loop = null;
        entry.value.setValue(0);
      }
    };
  }, [duration, easing, entry, on, rest]);

  return entry.value;
}

export interface TurningChevronProps {
  open: boolean;
  size?: number;
  color: string;
  animate?: boolean;
}

export const TurningChevron = memo(function TurningChevron({
  open,
  size = 14,
  color,
  animate = true,
}: TurningChevronProps) {
  const reduceMotion = useReduceMotion();
  const progressRef = useRef<Animated.Value | null>(null);
  if (progressRef.current === null) {
    progressRef.current = new Animated.Value(open ? 1 : 0);
  }
  const progress = progressRef.current;
  const prevOpenRef = useRef(open);

  useEffect(() => {
    const target = open ? 1 : 0;
    if (prevOpenRef.current === open) {
      if (reduceMotion || !animate) {
        progress.stopAnimation();
        progress.setValue(target);
      }
      return;
    }
    prevOpenRef.current = open;

    if (reduceMotion || !animate) {
      progress.stopAnimation();
      progress.setValue(target);
      return;
    }

    ensureWebGlobal();
    const anim = Animated.timing(progress, {
      toValue: target,
      duration: 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: Platform.OS !== "web",
    });
    anim.start();
    return () => {
      anim.stop();
    };
  }, [animate, open, progress, reduceMotion]);

  const rotate = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 1],
        outputRange: ["0deg", "90deg"],
      }),
    [progress],
  );

  if (reduceMotion || !animate) {
    return (
      <View
        style={[
          styles.chevronBox,
          {
            width: size,
            height: size,
            transform: [{ rotate: open ? "90deg" : "0deg" }],
          },
        ]}
      >
        <Icon name="ChevronRight" size={size} color={color} />
      </View>
    );
  }

  return (
    <Animated.View
      style={[
        styles.chevronBox,
        {
          width: size,
          height: size,
          transform: [{ rotate }],
        },
      ]}
    >
      <Icon name="ChevronRight" size={size} color={color} />
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  chevronBox: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
});
