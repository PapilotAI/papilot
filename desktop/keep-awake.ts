export interface ElectronPowerSaveBlocker {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

/**
 * Coordinates Electron's native `powerSaveBlocker` from backend keep-awake IPC
 * signals so macOS, Windows, and Linux desktop builds inhibit sleep without
 * spawning duplicate OS helper processes.
 */
export function desktopKeepAwake(blocker: ElectronPowerSaveBlocker) {
  let blockerId: number | null = null;
  const stop = () => {
    if (blockerId === null) return;
    const id = blockerId;
    blockerId = null;
    try {
      if (blocker.isStarted(id)) blocker.stop(id);
    } catch {
      /* ignore teardown errors */
    }
  };
  return {
    setActive(active: boolean) {
      if (active) {
        if (blockerId === null || !blocker.isStarted(blockerId)) {
          try {
            blockerId = blocker.start('prevent-app-suspension');
          } catch {
            blockerId = null;
          }
        }
      } else {
        stop();
      }
    },
    get active(): boolean {
      if (blockerId === null) return false;
      try {
        return blocker.isStarted(blockerId);
      } catch {
        return false;
      }
    },
    close() {
      stop();
    },
  };
}

export interface KeepAwakeMessageSource {
  on(event: 'message', listener: (message: unknown) => void): unknown;
  off?(event: 'message', listener: (message: unknown) => void): unknown;
  removeListener?(event: 'message', listener: (message: unknown) => void): unknown;
}

/**
 * Subscribes to backend keep-awake IPC messages immediately after spawn (before
 * awaiting `papilot:ready`) so an initial busy/queued task is never missed, and
 * also honors `keepAwake` carried in the `papilot:ready` handshake.
 */
export function attachBackendKeepAwake(
  source: KeepAwakeMessageSource,
  controller: ReturnType<typeof desktopKeepAwake>,
  isCurrent: () => boolean,
): () => void {
  let sawExplicitUpdate = false;
  const onMessage = (message: unknown) => {
    if (!isCurrent() || !message || typeof message !== 'object') return;
    const record = message as Record<string, unknown>;
    if (record.type === 'papilot:keep-awake-reset') {
      // A WSL bridge may outlive several backend attempts.
      sawExplicitUpdate = false;
      controller.setActive(false);
    } else if (record.type === 'papilot:keep-awake' && typeof record.active === 'boolean') {
      sawExplicitUpdate = true;
      controller.setActive(record.active);
    } else if (record.type === 'papilot:ready' && typeof record.keepAwake === 'boolean' && !sawExplicitUpdate) {
      controller.setActive(record.keepAwake);
    }
  };
  source.on('message', onMessage);
  return () => {
    if (source.off) source.off('message', onMessage);
    else source.removeListener?.('message', onMessage);
  };
}
