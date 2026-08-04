import { useCallback, useEffect, useRef, useState } from 'react';

import { log, logOnce } from '../diagnostics';
import { CameraConnection } from './connection';
import type { CameraStatus, ConnectionState, PreviewFrame, StreamStats } from './types';

const INITIAL_STATS: StreamStats = {
  fps: 0,
  seq: 0,
  dropped: 0,
  gaps: 0,
  latencyMs: 0,

  kbPerSec: 0,
};

/**
 * React binding for {@link CameraConnection}. Starts discovering on mount and keeps the link up
 * for the life of the screen — there is no connect button, because a viewfinder that needs to be
 * told to start is not a viewfinder.
 */
export function useCameraStream() {
  const [state, setState] = useState<ConnectionState>('idle');
  const [frame, setFrame] = useState<PreviewFrame | null>(null);
  const [status, setStatus] = useState<CameraStatus | null>(null);
  const [stats, setStats] = useState<StreamStats>(INITIAL_STATS);
  const [host, setHost] = useState<string | null>(null);

  const connectionRef = useRef<CameraConnection | null>(null);

  useEffect(() => {
    // useState setters are stable, so these callbacks can be bound once at construction and the
    // connection never needs rebuilding.
    const connection = new CameraConnection({
      // State transitions are logged because they are the first half of the trail when nothing
      // appears on screen: reaching "streaming" moves the suspect from the network to the
      // renderer, and never reaching it moves it the other way.
      onState: (next) => {
        log(`Link: ${next}`);
        setState(next);
      },
      onFrame: (next) => {
        logOnce('first-frame', `First frame received: seq ${next.seq}, ${next.bytes.length} bytes`);
        setFrame(next);
      },
      onStatus: setStatus,
      onStats: setStats,
      onHost: (next) => {
        log(next ? `Camera at ${next}` : 'Camera address cleared, rediscovering');
        setHost(next);
      },
    });

    connectionRef.current = connection;
    connection.start();

    return () => {
      connection.stop();
      connectionRef.current = null;
    };
  }, []);

  const connectTo = useCallback((manualHost: string) => {
    connectionRef.current?.setHost(manualHost);
  }, []);

  return { state, frame, status, stats, host, connectTo };
}
