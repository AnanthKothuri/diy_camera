import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ConnectionState } from '../camera/types';
import { colors, mono } from './theme';

interface Props {
  state: ConnectionState;
  /** Frames actually painted per second — what you are really seeing, not what arrived. */
  fps: number;
}

const LABEL: Record<ConnectionState, string> = {
  idle: 'IDLE',
  discovering: 'SEARCHING',
  connecting: 'CONNECTING',
  streaming: 'LIVE',
  reconnecting: 'RECONNECTING',
};

function tintFor(state: ConnectionState): string {
  if (state === 'streaming') return colors.accent;
  if (state === 'reconnecting' || state === 'idle') return colors.error;
  return colors.warning;
}

/**
 * The only thing overlaying the viewfinder.
 *
 * The frame rate shown is *painted* frames, not received ones. Those differ whenever the phone
 * cannot keep up, and painted is the honest number here — it is what you are actually looking at.
 *
 * Insets come from the safe-area context rather than fixed padding because this has to sit
 * clear of the notch in both orientations, and in landscape the notch moves to the side.
 */
export const StatusLabel = React.memo(function StatusLabel({ state, fps }: Props) {
  const insets = useSafeAreaInsets();
  const tint = tintFor(state);

  return (
    <View
      style={[styles.root, { top: insets.top + 10, left: insets.left + 14 }]}
      pointerEvents="none"
    >
      <View style={[styles.dot, { backgroundColor: tint }]} />
      <Text style={[styles.label, { color: tint }]}>{LABEL[state]}</Text>
      <Text style={styles.fps}>{fps} FPS</Text>
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    marginRight: 8,
  },
  label: {
    fontFamily: mono,
    fontSize: 12,
    letterSpacing: 1.5,
  },
  fps: {
    fontFamily: mono,
    fontSize: 12,
    color: colors.textDim,
    marginLeft: 10,
  },
});
