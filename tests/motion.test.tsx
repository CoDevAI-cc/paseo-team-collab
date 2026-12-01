import React, { act } from "react";
import { AccessibilityInfo, Animated, Platform, StyleSheet, View } from "react-native";
import TestRenderer from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
  };
});

import { TurningChevron } from "../client/motion.js";
import { StatusSpinner } from "../client/ui-primitives.js";

const ORIGINAL_PLATFORM_OS = Platform.OS;
const ORIGINAL_WINDOW = Reflect.get(globalThis, "window") as unknown;

function setPlatformOs(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, "OS", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: os,
  });
}

function installMatchMedia(initialMatches: boolean) {
  let currentMatches = initialMatches;
  const listeners = new Set<(event: { matches: boolean }) => void>();

  const mql = {
    get matches() {
      return currentMatches;
    },
    media: "(prefers-reduced-motion: reduce)",
    addEventListener: vi.fn((type: string, cb: (event: { matches: boolean }) => void) => {
      if (type === "change") listeners.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: (event: { matches: boolean }) => void) => {
      if (type === "change") listeners.delete(cb);
    }),
  };

  Reflect.set(globalThis, "window", {
    matchMedia: vi.fn(() => mql),
  });

  return {
    mql,
    emitChange(nextMatches: boolean) {
      currentMatches = nextMatches;
      for (const listener of listeners) {
        listener({ matches: nextMatches });
      }
    },
  };
}

describe("client/motion shared loop and reduced-motion behavior", () => {
  const roots: TestRenderer.ReactTestRenderer[] = [];

  function mount(element: React.ReactElement): TestRenderer.ReactTestRenderer {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(element);
    });
    roots.push(renderer);
    return renderer;
  }

  beforeEach(() => {
    setPlatformOs("web");
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    setPlatformOs(ORIGINAL_PLATFORM_OS);
    if (ORIGINAL_WINDOW === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Reflect.set(globalThis, "window", ORIGINAL_WINDOW);
    }
    vi.restoreAllMocks();
  });

  it("shares a single Animated.loop across two StatusSpinner instances and stops only when the last unmounts", () => {
    installMatchMedia(false);

    const startSpy = vi.fn();
    const stopSpy = vi.fn();
    const originalLoop = Animated.loop.bind(Animated);
    const loopSpy = vi.spyOn(Animated, "loop").mockImplementation((anim, config) => {
      const real = originalLoop(anim, config);
      return {
        start: (cb) => {
          startSpy();
          real.start(cb);
        },
        stop: () => {
          stopSpy();
          real.stop();
        },
        reset: () => real.reset(),
      };
    });

    function TwoSpinners({ showFirst, showSecond }: { showFirst: boolean; showSecond: boolean }) {
      return (
        <View>
          {showFirst ? <StatusSpinner color="#38bdf8" accessibilityLabel="first-spinner" /> : null}
          {showSecond ? (
            <StatusSpinner color="#22c55e" accessibilityLabel="second-spinner" />
          ) : null}
        </View>
      );
    }

    const renderer = mount(<TwoSpinners showFirst showSecond />);
    expect(loopSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).not.toHaveBeenCalled();

    // Unmount first spinner -> shared loop remains active for second spinner.
    act(() => {
      renderer.update(<TwoSpinners showFirst={false} showSecond />);
    });
    expect(loopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).not.toHaveBeenCalled();

    // Unmount last spinner -> shared loop stops cleanly.
    act(() => {
      renderer.update(<TwoSpinners showFirst={false} showSecond={false} />);
    });
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps StatusSpinner static and snaps TurningChevron when web matchMedia prefers-reduced-motion is true", () => {
    const mm = installMatchMedia(true);
    const loopSpy = vi.spyOn(Animated, "loop");
    const timingSpy = vi.spyOn(Animated, "timing");

    const spinnerTree = mount(
      <StatusSpinner color="#38bdf8" accessibilityLabel="reduced-spinner" />,
    );
    expect(loopSpy).not.toHaveBeenCalled();
    expect(spinnerTree.root.findAllByType(Animated.View)).toHaveLength(0);
    const progressNode = spinnerTree.root.findByProps({ accessibilityRole: "progressbar" });
    expect(progressNode.props.accessibilityLabel).toBe("reduced-spinner");

    const chevronTree = mount(<TurningChevron open={false} size={13} color="#9aa4b2" />);
    expect(timingSpy).not.toHaveBeenCalled();

    act(() => {
      chevronTree.update(<TurningChevron open size={13} color="#9aa4b2" />);
    });
    expect(timingSpy).not.toHaveBeenCalled();

    const chevronBox = chevronTree.root.findAllByType(View)[0];
    const flatStyle = StyleSheet.flatten(chevronBox.props.style);
    expect(flatStyle.transform).toEqual([{ rotate: "90deg" }]);

    // Verify change listener toggles motion off if enabled dynamically.
    act(() => {
      mm.emitChange(false);
    });
    expect(loopSpy).toHaveBeenCalledTimes(1);

    act(() => {
      mm.emitChange(true);
    });
    expect(spinnerTree.root.findAllByType(Animated.View)).toHaveLength(0);
  });

  it("keeps StatusSpinner static and snaps TurningChevron on native when AccessibilityInfo.isReduceMotionEnabled resolves true", async () => {
    setPlatformOs("ios");
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
      remove: vi.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

    const loopSpy = vi.spyOn(Animated, "loop");
    const timingSpy = vi.spyOn(Animated, "timing");

    const spinnerTree = mount(
      <StatusSpinner color="#38bdf8" accessibilityLabel="native-reduced-spinner" />,
    );
    const chevronTree = mount(<TurningChevron open={false} size={13} color="#9aa4b2" />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(loopSpy).not.toHaveBeenCalled();
    expect(spinnerTree.root.findAllByType(Animated.View)).toHaveLength(0);
    expect(spinnerTree.root.findByProps({ accessibilityRole: "progressbar" })).toBeTruthy();

    act(() => {
      chevronTree.update(<TurningChevron open size={13} color="#9aa4b2" />);
    });
    expect(timingSpy).not.toHaveBeenCalled();
    const flatStyle = StyleSheet.flatten(chevronTree.root.findAllByType(View)[0].props.style);
    expect(flatStyle.transform).toEqual([{ rotate: "90deg" }]);
  });

  it("animates TurningChevron over 160ms when motion is enabled, and snaps when animate={false}", () => {
    installMatchMedia(false);
    const timingSpy = vi.spyOn(Animated, "timing");

    const animatedChevron = mount(<TurningChevron open={false} size={13} color="#9aa4b2" />);
    expect(timingSpy).not.toHaveBeenCalled();

    act(() => {
      animatedChevron.update(<TurningChevron open size={13} color="#9aa4b2" />);
    });
    expect(timingSpy).toHaveBeenCalledTimes(1);
    expect(timingSpy.mock.calls[0]?.[1]).toMatchObject({
      toValue: 1,
      duration: 160,
      useNativeDriver: false,
    });

    timingSpy.mockClear();

    const snappedChevron = mount(
      <TurningChevron open={false} size={13} color="#9aa4b2" animate={false} />,
    );
    act(() => {
      snappedChevron.update(<TurningChevron open size={13} color="#9aa4b2" animate={false} />);
    });
    expect(timingSpy).not.toHaveBeenCalled();
    const flatStyle = StyleSheet.flatten(snappedChevron.root.findAllByType(View)[0].props.style);
    expect(flatStyle.transform).toEqual([{ rotate: "90deg" }]);
  });
});
