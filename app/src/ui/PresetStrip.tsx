import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Recipe } from '../style/recipe';
import { colors, mono } from './theme';

interface Props {
  presets: Recipe[];
  active: Recipe;
  onSelect: (recipe: Recipe) => void;
  onCapture: () => void;
  /** A still capture is in flight — a mode switch and a full-resolution transfer, not instant. */
  capturing: boolean;
  /** Transient line under the strip — the saved filename, or why it failed. */
  message: string | null;
}

/**
 * The only chrome besides the status label, and it is hidden until asked for.
 *
 * The viewfinder is deliberately bare: image edge to edge, one small label. Permanent controls
 * would undo that, so this appears on a tap and takes itself away again. The shutter lives here
 * rather than on the always-visible layer for the same reason — a camera you are composing with
 * should show you the picture, not the buttons.
 */
export function PresetStrip({ presets, active, onSelect, onCapture, capturing, message }: Props) {
  const insets = useSafeAreaInsets();

  return (
    <View
      style={[
        styles.root,
        {
          paddingBottom: insets.bottom + 14,
          paddingLeft: insets.left + 16,
          paddingRight: insets.right + 16,
        },
      ]}
      pointerEvents="box-none"
    >
      {message ? <Text style={styles.message}>{message}</Text> : null}

      <View style={styles.row}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.presets}
        >
          {presets.map((preset) => {
            const selected = preset.name === active.name;
            return (
              <Pressable
                key={preset.name}
                onPress={() => onSelect(preset)}
                style={[styles.preset, selected && styles.presetActive]}
              >
                <Text style={[styles.presetText, selected && styles.presetTextActive]}>
                  {preset.name.toUpperCase()}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        <Pressable
          onPress={onCapture}
          disabled={capturing}
          style={[styles.shutter, capturing && styles.shutterBusy]}
          hitSlop={10}
        >
          {capturing ? (
            <ActivityIndicator color={colors.text} />
          ) : (
            <View style={styles.shutterInner} />
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
  },
  message: {
    fontFamily: mono,
    fontSize: 11,
    color: colors.text,
    backgroundColor: colors.panel,
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    marginBottom: 10,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  presets: {
    alignItems: 'center',
    paddingRight: 12,
  },
  preset: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 4,
    backgroundColor: colors.panel,
    marginRight: 8,
  },
  presetActive: {
    backgroundColor: colors.accent,
  },
  presetText: {
    fontFamily: mono,
    fontSize: 12,
    letterSpacing: 1.5,
    color: colors.text,
  },
  presetTextActive: {
    color: '#000000',
    fontWeight: '700',
  },
  shutter: {
    width: 52,
    height: 52,
    borderRadius: 26,
    borderWidth: 2,
    borderColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterBusy: {
    opacity: 0.5,
  },
  shutterInner: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.text,
  },
});
