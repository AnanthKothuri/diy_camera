import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useCameraStream } from './src/camera/useCameraStream';
import { PRESETS } from './src/style/presets';
import type { Recipe } from './src/style/recipe';
import { saveStyledCapture } from './src/style/save';
import { ConnectScreen } from './src/ui/ConnectScreen';
import { PresetStrip } from './src/ui/PresetStrip';
import { StatusLabel } from './src/ui/StatusLabel';
import { Viewfinder } from './src/ui/Viewfinder';
import { absoluteFill, colors, mono } from './src/ui/theme';

/** How long the controls stay up after a tap before taking themselves away again. */
const CONTROLS_TIMEOUT_MS = 5000;
/** How long a "saved" or "failed" line lingers. */
const MESSAGE_TIMEOUT_MS = 3000;

export default function App() {
  const { state, frame, status, connectTo } = useCameraStream();
  const [recipe, setRecipe] = useState<Recipe>(PRESETS[0]);
  const [renderFps, setRenderFps] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pipelineError, setPipelineError] = useState<string | null>(null);

  const controlsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The freshest frame, kept out of state so the shutter can reach it without making every
  // arriving frame a dependency of the capture callback.
  const latestBytes = useRef<Uint8Array | null>(null);
  latestBytes.current = frame?.bytes ?? null;

  // Landscape, always — a camera has one orientation and turning the phone should not reframe
  // the shot. lockAsync is what actually enforces this: the app.json setting covers a standalone
  // build, but only this overrides the device's own rotation setting, so the view stays put even
  // if the phone is held upright or rotation lock is on.
  useEffect(() => {
    ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE).catch(() => {
      // Not worth surfacing: on a device that refuses the lock the viewfinder still works, it
      // just rotates.
    });
  }, []);

  useEffect(
    () => () => {
      if (controlsTimer.current) clearTimeout(controlsTimer.current);
      if (messageTimer.current) clearTimeout(messageTimer.current);
    },
    []
  );

  const showControls = useCallback(() => {
    setControlsVisible(true);
    if (controlsTimer.current) clearTimeout(controlsTimer.current);
    controlsTimer.current = setTimeout(() => setControlsVisible(false), CONTROLS_TIMEOUT_MS);
  }, []);

  const flashMessage = useCallback((text: string) => {
    setMessage(text);
    if (messageTimer.current) clearTimeout(messageTimer.current);
    messageTimer.current = setTimeout(() => setMessage(null), MESSAGE_TIMEOUT_MS);
  }, []);

  const handleSelect = useCallback(
    (next: Recipe) => {
      setRecipe(next);
      showControls();
    },
    [showControls]
  );

  const handleCapture = useCallback(() => {
    const bytes = latestBytes.current;
    if (!bytes) {
      flashMessage('No frame to capture');
      return;
    }

    try {
      const saved = saveStyledCapture(bytes, recipe, { iso: status?.state.iso });
      flashMessage(`${saved.name} · ${saved.width}×${saved.height} · ${Math.round(saved.bytes / 1024)} kB · ${saved.recipeName}`);
    } catch (error) {
      flashMessage(`Capture failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    showControls();
  }, [recipe, status, flashMessage, showControls]);

  // Painted-frames-per-second, owned by the Viewfinder because only it knows when a frame
  // actually reached the screen. Updated once a second, and the callback must stay stable or
  // the memo on Viewfinder is pointless.
  const handleRenderFps = useCallback((fps: number) => setRenderFps(fps), []);

  // Until the first frame there is nothing to look at, so the connect screen owns the display.
  // Afterwards it never returns: a dropout keeps the last frame up and the label turns amber,
  // because a viewfinder that blanks on every WiFi hiccup is worse than a slightly stale one.
  const awaitingFirstFrame = frame === null;

  return (
    <SafeAreaProvider>
      <View style={styles.root}>
        <StatusBar style="light" hidden />

        <Viewfinder
          bytes={frame?.bytes ?? null}
          recipe={recipe}
          iso={status?.state.iso}
          onRenderFps={handleRenderFps}
          onError={setPipelineError}
        />

        {/* A pipeline that cannot draw must say so on the device. Reading the Metro console is
            not always possible, and a black screen explains nothing by itself. */}
        {pipelineError ? (
          <View style={styles.errorBanner} pointerEvents="none">
            <Text style={styles.errorText}>RENDER FAILED</Text>
            <Text style={styles.errorDetail}>{pipelineError}</Text>
          </View>
        ) : null}

        {awaitingFirstFrame ? (
          <ConnectScreen state={state} onConnect={connectTo} />
        ) : (
          <>
            {/* Sits under the strip in z-order, so taps on a preset reach the preset. */}
            <Pressable style={styles.tapTarget} onPress={showControls} />

            <StatusLabel state={state} fps={renderFps} />

            {controlsVisible ? (
              <PresetStrip
                presets={PRESETS}
                active={recipe}
                onSelect={handleSelect}
                onCapture={handleCapture}
                message={message}
              />
            ) : null}
          </>
        )}
      </View>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.background,
  },
  tapTarget: {
    ...absoluteFill,
  },
  errorBanner: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: '40%',
    paddingHorizontal: 24,
    alignItems: 'center',
  },
  errorText: {
    fontFamily: mono,
    fontSize: 14,
    letterSpacing: 2,
    color: colors.error,
    marginBottom: 8,
  },
  errorDetail: {
    fontFamily: mono,
    fontSize: 11,
    color: colors.text,
    textAlign: 'center',
    lineHeight: 16,
  },
});
