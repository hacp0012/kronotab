import { useEffect } from 'react';

export const KRONOTAB_UI_PORT_NAME = 'kronotab-ui';

/**
 * Signale au Service Worker (background.ts) qu'une fenêtre UI KronoTab est active.
 * Permet d'activer la connexion Realtime SDK uniquement lorsqu'au moins une vue est ouverte
 * et de basculer en veille réseau dès que toutes les fenêtres sont fermées.
 */
export function useSyncUiPresence(): void {
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
      return;
    }

    let port: chrome.runtime.Port | null = null;
    let disposed = false;

    const connectPort = () => {
      if (disposed || port) return;
      try {
        const nextPort = chrome.runtime.connect({
          name: KRONOTAB_UI_PORT_NAME,
        });
        port = nextPort;
        nextPort.onDisconnect.addListener(() => {
          if (port === nextPort) {
            port = null;
          }
        });
      } catch {
        port = null;
      }
    };

    connectPort();

    const handleVisibilityOrFocus = () => {
      if (
        !disposed &&
        !port &&
        (typeof document === 'undefined' ||
          document.visibilityState === 'visible')
      ) {
        connectPort();
      }
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      disposed = true;
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      if (port) {
        try {
          port.disconnect();
        } catch {
          // ignore
        }
        port = null;
      }
    };
  }, []);
}
