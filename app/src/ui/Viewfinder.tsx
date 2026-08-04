import { Canvas, Picture, Skia, type SkImage, type SkPicture } from '@shopify/react-native-skia';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';

import { describeError, logOnce, warnThrottled } from '../diagnostics';
import type { Recipe } from '../style/recipe';
import { decodeFrame, drawStyled } from '../style/render';
import { absoluteFill, colors } from './theme';

interface Props {
  /** JPEG bytes exactly as the camera sent them. */
  bytes: Uint8Array | null;
  recipe: Recipe;
  /**
   * Sensor sensitivity the camera reported, for ISO-linked grain.
   *
   * Live camera state rather than part of the recipe on purpose: a recipe describes a *look* and
   * has to be portable between shots, while ISO belongs to the exposure that was actually made.
   */
  iso?: number;
  /** Frames actually painted per second. Called once a second, so it costs nothing per frame. */
  onRenderFps?: (fps: number) => void;
  /**
   * Raised when the pipeline cannot draw at all — a shader that will not compile, a cube that
   * will not upload. Distinct from a frame that fails to decode, which is recoverable and only
   * logged. This one has to reach the screen: a black viewfinder that explains nothing is the
   * failure mode this callback exists to prevent.
   */
  onError?: (message: string | null) => void;
}

/** An image and the picture drawn from it. Neither may be freed while the other is alive. */
interface Generation {
  image: SkImage;
  picture: SkPicture;
}

/**
 * The live image, styled, and nothing else.
 *
 * Skia replaced React Native's <Image> here, and that deleted two workarounds along with it. The
 * old version double-buffered two stacked views and gated decodes behind a watchdog, because
 * handing a stream of `data:` URIs to one <Image> does not reliably repaint — the picture would
 * freeze on frame one while every statistic stayed perfect. None of that failure mode exists when
 * the renderer is told explicitly what to draw, so none of that machinery survives.
 *
 * Two things it *does* have to get right:
 *
 * **1. Drop, never queue.** Decoding is synchronous, so there is no queue to grow: each arriving
 * frame replaces the last one in props, and if decoding falls behind the frame interval React
 * simply commits fewer renders and the intermediate frames are never looked at. The rule that
 * needed machinery at every other layer of this system is free here.
 *
 * **2. Free frames one generation late.** An SkImage is native memory, and at 20fps not releasing
 * it is roughly 24 MB/s of pressure. But it cannot be released the moment it is replaced either:
 * the picture on screen still references it until the *next* render commits. So each generation
 * is retired only when the one after it arrives, by which point it is certainly off screen.
 */
export const Viewfinder = React.memo(function Viewfinder({
  bytes,
  recipe,
  iso,
  onRenderFps,
  onError,
}: Props) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [picture, setPicture] = useState<SkPicture | null>(null);

  const current = useRef<Generation | null>(null);
  const retired = useRef<Generation | null>(null);
  const painted = useRef(0);

  const release = useCallback((generation: Generation | null) => {
    if (!generation) return;
    generation.picture.dispose();
    generation.image.dispose();
  }, []);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    logOnce('canvas-size', `Viewfinder laid out at ${Math.round(width)}x${Math.round(height)}`);
    setSize((previous) =>
      previous && previous.width === width && previous.height === height
        ? previous
        : { width, height }
    );
  }, []);

  useEffect(() => {
    if (!bytes) {
      warnThrottled('no-bytes', 5000, 'No frame bytes yet — nothing to draw');
      return;
    }
    if (!size) {
      warnThrottled('no-size', 5000, 'Viewfinder has no layout size yet — nothing to draw');
      return;
    }

    // A frame that will not decode is a frame worth skipping, not a reason to blank the screen:
    // truncated JPEGs happen on a flaky link and the last good frame beats nothing. decodeFrame
    // logs the reason, rate-limited, so a *permanent* failure is still visible.
    const image = decodeFrame(bytes);
    if (!image) return;

    let generation: Generation;
    try {
      const recorder = Skia.PictureRecorder();
      drawStyled(
        recorder.beginRecording({ x: 0, y: 0, width: size.width, height: size.height }),
        image,
        recipe,
        size.width,
        size.height,
        { iso }
      );
      generation = { image, picture: recorder.finishRecordingAsPicture() };
    } catch (error) {
      // Shader or cube failure: not recoverable by waiting, and it would otherwise present as a
      // black screen. Report it, and drop the image we are no longer going to draw.
      image.dispose();
      const message = describeError(error);
      warnThrottled('draw-failed', 2000, `Could not draw frame: ${message}`);
      onError?.(message);
      return;
    }

    onError?.(null);
    release(retired.current);
    retired.current = current.current;
    current.current = generation;

    painted.current++;
    logOnce('first-paint', 'First styled frame painted');
    setPicture(generation.picture);
  }, [bytes, recipe, iso, size, release, onError]);

  useEffect(() => {
    const timer = setInterval(() => {
      onRenderFps?.(painted.current);
      painted.current = 0;
    }, 1000);
    return () => clearInterval(timer);
  }, [onRenderFps]);

  // Unmount is the only point at which both generations are certainly unreferenced.
  useEffect(
    () => () => {
      release(retired.current);
      release(current.current);
      retired.current = null;
      current.current = null;
    },
    [release]
  );

  return (
    <View style={styles.container} onLayout={handleLayout}>
      <Canvas style={styles.canvas} opaque>
        {picture ? <Picture picture={picture} /> : null}
      </Canvas>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    ...absoluteFill,
    backgroundColor: colors.background,
  },
  canvas: {
    flex: 1,
  },
});
