import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ConnectionState } from '../camera/types';
import { absoluteFill, colors, mono } from './theme';

interface Props {
  state: ConnectionState;
  onConnect: (host: string) => void;
}

const MESSAGE: Record<ConnectionState, string> = {
  idle: 'Not searching',
  discovering: 'Searching the network for a camera',
  connecting: 'Camera found — opening the stream',
  streaming: 'Streaming',
  reconnecting: 'Camera unreachable — retrying',
};

/**
 * Shown only until the first frame arrives. After that the last frame stays on screen through
 * dropouts, because blanking a viewfinder the moment WiFi hiccups is worse than showing a
 * slightly stale image with a warning on it.
 *
 * The manual address field is a fallback that should never be needed: discovery tries the
 * remembered address first, then scans the subnet. It exists because a viewfinder that cannot be
 * pointed at a known-good address is impossible to debug on someone else's network.
 */
export function ConnectScreen({ state, onConnect }: Props) {
  const [host, setHost] = useState('');
  const insets = useSafeAreaInsets();
  const searching = state === 'discovering' || state === 'connecting';

  return (
    <View
      style={[
        styles.root,
        // Landscape leaves far less vertical room and moves the notch to the side, so the
        // padding has to come from the safe area rather than fixed portrait numbers.
        { paddingLeft: insets.left + 28, paddingRight: insets.right + 28 },
      ]}
    >
      <Text style={styles.title}>DIY CAMERA</Text>

      <View style={styles.statusRow}>
        {searching ? <ActivityIndicator color={colors.accent} style={styles.spinner} /> : null}
        <Text style={styles.status}>{MESSAGE[state]}</Text>
      </View>

      <Text style={styles.hint}>
        Make sure the phone and the camera are on the same WiFi network.
      </Text>

      <View style={styles.manual}>
        <Text style={styles.manualLabel}>OR ENTER THE ADDRESS</Text>
        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            value={host}
            onChangeText={setHost}
            placeholder="192.168.1.42"
            placeholderTextColor={colors.textDim}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="numbers-and-punctuation"
            onSubmitEditing={() => host.trim() && onConnect(host.trim())}
            returnKeyType="go"
          />
          <TouchableOpacity
            style={[styles.button, !host.trim() && styles.buttonDisabled]}
            disabled={!host.trim()}
            onPress={() => onConnect(host.trim())}
          >
            <Text style={styles.buttonText}>GO</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    ...absoluteFill,
    backgroundColor: colors.background,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontFamily: mono,
    fontSize: 20,
    letterSpacing: 5,
    color: colors.accent,
    marginBottom: 22,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  spinner: {
    marginRight: 10,
  },
  status: {
    fontFamily: mono,
    fontSize: 14,
    color: colors.text,
    textAlign: 'center',
  },
  hint: {
    fontFamily: mono,
    fontSize: 12,
    color: colors.textDim,
    textAlign: 'center',
    marginTop: 14,
    lineHeight: 18,
  },
  manual: {
    marginTop: 26,
    width: '100%',
    maxWidth: 460,
  },
  manualLabel: {
    fontFamily: mono,
    fontSize: 10,
    letterSpacing: 2,
    color: colors.textDim,
    marginBottom: 10,
    textAlign: 'center',
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  input: {
    flex: 1,
    fontFamily: mono,
    fontSize: 16,
    color: colors.text,
    backgroundColor: '#141414',
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  button: {
    marginLeft: 10,
    paddingHorizontal: 20,
    paddingVertical: 13,
    borderRadius: 6,
    backgroundColor: colors.accent,
  },
  buttonDisabled: {
    opacity: 0.3,
  },
  buttonText: {
    fontFamily: mono,
    fontSize: 14,
    fontWeight: '700',
    color: '#000000',
    letterSpacing: 1,
  },
});
