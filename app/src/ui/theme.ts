import { Platform } from 'react-native';

/**
 * A viewfinder is a dark instrument, not an app screen. Everything here stays out of the way of
 * the image: black surround so the frame is the only bright thing, and a single green accent
 * matched to the counter burned into the test pattern so the two read as one system.
 */
export const colors = {
  background: '#000000',
  panel: 'rgba(0, 0, 0, 0.65)',
  accent: '#00ff66',
  text: '#f2f2f2',
  textDim: '#8a8a8a',
  warning: '#ffb020',
  error: '#ff4d4d',
};

/** Instrument readouts are monospaced so digits stop jittering as values change. */
export const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

/**
 * Ours, rather than React Native's, because RN swapped these two names between versions:
 * in 0.81 `StyleSheet.absoluteFill` is a *registered style ID* and spreading it silently
 * yields nothing (the spreadable object is `absoluteFillObject`), while in 0.86 the object
 * took over the `absoluteFill` name and `absoluteFillObject` was removed entirely. A layout
 * that fails silently on half the SDK versions is not worth the import.
 */
export const absoluteFill = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
} as const;

// Safe-area padding now comes from react-native-safe-area-context at the point of use. Fixed
// numbers cannot work once the app is locked to landscape, where the notch moves to the side.
