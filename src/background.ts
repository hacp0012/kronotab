import type {
  ZenbaseRealtimeDbEvent,
  ZenbaseRealtimeStatus,
} from '@hacp0012/zenbase-sdk';
import {
  DEFAULT_KANBAN_TEMPLATES,
  DEFAULT_KANBANS,
  DEFAULT_NOTES,
  DEFAULT_THEME_SETTINGS,
  DEFAULT_TIMERS,
  DEFAULT_TODO_LISTS,
  DEFAULT_ZENBASE_CONFIG,
  DEFAULT_ZENBASE_SYNC_SETTINGS,
  DEFAULT_ZENBASE_SYNC_STATE,
  StoredAuthSession,
  SyncDomain,
  TODOS_KANBAN_BOARD_ID,
  TimerItem,
  TimerSoundId,
  ZenbaseSyncSettings,
} from './shared/types';
import { KRONOTAB_UI_PORT_NAME } from './shared/useSyncUiPresence';
import {
  clearSharedZenbaseClient,
  getSharedZenbaseClient,
  isZenbaseConfigured,
  markSessionVerified,
} from './shared/zenbaseClient';
import {
  RemoteSyncDomainDoc,
  SYNCED_STORAGE_KEYS,
  SYNC_COLLECTION,
  SYNC_META_KEY,
  SYNC_SETTINGS_KEY,
  SYNC_STATE_KEY,
  SyncedStorageKey,
  applyRealtimeRemoteDoc,
  computeDomainHash,
  normalizeSyncMeta,
  readSyncSettings,
  recordLocalStorageDiff,
  runBidirectionalSync,
  storageKeyToDomain,
  writeSyncState,
} from './shared/zenbaseSyncEngine';

export const ALARM_PREFIX = 'kronotab_timer_';
export const BADGE_TICK_ALARM = 'kronotab_badge_tick';
export const NOTIF_PREFIX = 'kronotab_notif__';
export const ZENBASE_SYNC_ALARM = 'kronotab_zenbase_sync';
export const ZENBASE_SYNC_PUSH_ALARM = 'kronotab_zenbase_sync_push';

const AUTH_SESSION_KEY = 'zenbaseAuthSession';
const SYNC_DEBOUNCE_MS = 5_000; // Regroupe les éditions rapides (notes, todos, kanban) sur 5s
const SYNC_MAX_WAIT_MS = 20_000; // Garantit un envoi au plus tard toutes les 20s en frappe continue
const SYNC_PUSH_ALARM_DELAY_MS = 35_000; // Filet de sécurité MV3 si le SW s'endort avant le timer
const MIN_AUTO_PULL_INTERVAL_MS = 30_000; // Cooldown anti-rafales entre pulls automatiques
const SYNC_PERIOD_MINUTES_REALTIME = 15; // Réconciliation delta de sécurité quand Realtime WS est actif
const SYNC_PERIOD_MINUTES_FALLBACK_ACTIVE = 5; // Polling delta adaptatif quand une UI est ouverte sans Realtime
const SYNC_PERIOD_MINUTES_IDLE = 30; // Veille réseau quand aucune fenêtre KronoTab n'est ouverte
const REALTIME_UNAVAILABLE_COOLDOWN_MS = 15 * 60 * 1000; // Backoff 15 min si Realtime est désactivé côté serveur
const UI_IDLE_DISCONNECT_GRACE_MS = 15_000; // Délai avant fermeture WS après fermeture de la dernière fenêtre UI

let isApplyingRemoteWrite = false;
let suppressRemoteEchoUntil = 0;
let isSyncInFlight = false;
let syncQueued = false;
let syncQueuedMode: 'auto' | 'full' | 'delta' | 'push_only' = 'auto';
let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let debounceFirstQueuedAt: number | null = null;
let lastAutoPullAttemptAt = 0;
let currentSyncAlarmPeriodMinutes: number | null = null;
const pendingDirtyDomains = new Set<SyncDomain>();

// État de la connexion Realtime SDK v1.5.0 et présence UI
const activeUiPorts = new Set<chrome.runtime.Port>();
let uiIdleDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
let realtimeUnsubscribe: (() => void) | null = null;
let realtimeStatusUnsubscribe: (() => void) | null = null;
let realtimeActiveKey: string | null = null;
let realtimeConnected = false;
let realtimeConnectingPromise: Promise<void> | null = null;
let realtimeUnavailableUntil = 0;
let realtimeReconnectFailures = 0;

// 1. Ouvrir directement le Side Panel au clic sur l'icône de l'extension
if (typeof chrome !== 'undefined' && chrome.sidePanel) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error('Erreur setPanelBehavior:', error));
}

// 2. Mise à jour de l'indicateur visuel (Badge) sur l'icône de l'extension Chrome
function updateActionBadge(timers: TimerItem[]): void {
  if (!chrome.action) return;

  const ringingTimer = timers.find((t) => t.ringing);
  if (ringingTimer) {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#EF4444' });
    if (chrome.action.setBadgeTextColor) {
      chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    }
    return;
  }

  const runningTimers = timers.filter(
    (t) => t.status === 'running' && t.endTime && t.endTime > Date.now()
  );

  if (runningTimers.length === 0) {
    chrome.action.setBadgeText({ text: '' });
    chrome.alarms.clear(BADGE_TICK_ALARM);
    return;
  }

  // On affiche le temps restant du minuteur le plus proche de son terme (ex: "24m" ou "<1m")
  const nearest = runningTimers.reduce((prev, curr) =>
    (curr.endTime || Infinity) < (prev.endTime || Infinity) ? curr : prev
  );
  const remainingSec = Math.max(
    0,
    Math.ceil(((nearest.endTime || Date.now()) - Date.now()) / 1000)
  );
  const mins = Math.ceil(remainingSec / 60);
  const badgeLabel = mins >= 60 ? `${Math.floor(mins / 60)}h` : `${mins}m`;

  chrome.action.setBadgeText({ text: badgeLabel });
  chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
  if (chrome.action.setBadgeTextColor) {
    chrome.action.setBadgeTextColor({ color: '#141413' });
  }

  // Alarme périodique (toutes les 30s) pour rafraîchir le badge même si le Side Panel est fermé
  chrome.alarms.create(BADGE_TICK_ALARM, { periodInMinutes: 0.5 });
}

// 3. Initialiser les données par défaut lors de l'installation
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(
    [
      'todoLists',
      'kanbans',
      'kanbanTemplates',
      'activeKanbanId',
      'timers',
      'notes',
      'themeSettings',
    ],
    (res) => {
      const initialPayload: Record<string, unknown> = {};
      if (!res.todoLists) initialPayload.todoLists = DEFAULT_TODO_LISTS;
      if (!res.kanbans) initialPayload.kanbans = DEFAULT_KANBANS;
      if (!res.kanbanTemplates)
        initialPayload.kanbanTemplates = DEFAULT_KANBAN_TEMPLATES;
      if (!res.activeKanbanId)
        initialPayload.activeKanbanId = TODOS_KANBAN_BOARD_ID;
      if (!res.timers) initialPayload.timers = DEFAULT_TIMERS;
      if (!res.notes) initialPayload.notes = DEFAULT_NOTES;
      if (!res.themeSettings) initialPayload.themeSettings = DEFAULT_THEME_SETTINGS;

      if (Object.keys(initialPayload).length > 0) {
        chrome.storage.local.set(initialPayload);
      }
      updateActionBadge((res.timers as TimerItem[]) || DEFAULT_TIMERS);
    }
  );
});

// Helper pour créer ou réutiliser le document Offscreen Audio
let creatingOffscreenPromise: Promise<void> | null = null;
const finalizingTimerIds = new Set<string>();

async function hasOffscreenDocument(): Promise<boolean> {
  if (!chrome.offscreen) return false;
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');

  if ('getContexts' in chrome.runtime) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }

  const offscreenAny = chrome.offscreen as unknown as {
    hasDocument?: () => Promise<boolean>;
  };
  if (typeof offscreenAny.hasDocument === 'function') {
    return offscreenAny.hasDocument();
  }

  return false;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (!chrome.offscreen) return;
  if (await hasOffscreenDocument()) return;

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification:
        'Lecture de la sonnerie du minuteur KronoTab même lorsque le panneau latéral est fermé.',
    })
    .catch(() => {
      // Le document offscreen existe déjà
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

async function triggerOffscreenAlarmSound(
  soundId: TimerSoundId,
  loop: boolean
): Promise<void> {
  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'PLAY_ALARM_SOUND',
      soundId,
      loop,
    });
  } catch (err) {
    console.warn('Impossible de jouer le son offscreen:', err);
  }
}

async function stopOffscreenAlarmSound(): Promise<void> {
  try {
    if (!(await hasOffscreenDocument())) return;
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'STOP_ALARM_SOUND',
    });
  } catch {
    // ignore
  }
}

// 4. Synchroniser automatiquement les alarmes et le badge Chrome lorsque `timers` change
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.timers) return;

  const newTimers: TimerItem[] = changes.timers.newValue || [];
  const oldTimers: TimerItem[] = changes.timers.oldValue || [];

  updateActionBadge(newTimers);

  const wasRinging = oldTimers.some((t) => t.ringing);
  const anyRinging = newTimers.some((t) => t.ringing);
  if (wasRinging && !anyRinging) {
    void stopOffscreenAlarmSound();
  }

  oldTimers.forEach((oldTimer) => {
    const updated = newTimers.find((t) => t.id === oldTimer.id);
    if (!updated || updated.status !== 'running') {
      chrome.alarms.clear(`${ALARM_PREFIX}${oldTimer.id}`);
    }
    if (oldTimer.ringing && (!updated || !updated.ringing)) {
      chrome.notifications.clear(`${NOTIF_PREFIX}${oldTimer.id}`);
    }
  });

  newTimers.forEach((timer) => {
    const alarmName = `${ALARM_PREFIX}${timer.id}`;
    if (timer.status === 'running' && timer.endTime) {
      const delayMs = timer.endTime - Date.now();
      if (delayMs > 0) {
        chrome.alarms.create(alarmName, { when: timer.endTime });
      } else {
        finalizeExpiredTimer(timer.id);
      }
    } else {
      chrome.alarms.clear(alarmName);
    }
  });
});

// 5. Écouter le déclenchement des alarmes Chrome
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BADGE_TICK_ALARM) {
    chrome.storage.local.get(['timers'], (res) => {
      updateActionBadge((res.timers as TimerItem[]) || []);
    });
    return;
  }

  if (alarm.name === ZENBASE_SYNC_ALARM) {
    void triggerZenbaseSync({ manual: false, mode: 'delta', reason: 'alarm' });
    return;
  }

  if (alarm.name === ZENBASE_SYNC_PUSH_ALARM) {
    void triggerZenbaseSync({ manual: false, mode: 'push_only', reason: 'push_alarm' });
    return;
  }

  if (alarm.name.startsWith(ALARM_PREFIX)) {
    const timerId = alarm.name.replace(ALARM_PREFIX, '');
    finalizeExpiredTimer(timerId);
  }
});

// 6. Gérer les boutons d'action de la notification ("OK, d'accord" et "+1 Min")
chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  if (!notificationId.startsWith(NOTIF_PREFIX)) return;
  const timerId = notificationId.replace(NOTIF_PREFIX, '');

  stopOffscreenAlarmSound();
  chrome.notifications.clear(notificationId);

  chrome.storage.local.get(['timers'], (result) => {
    const timers: TimerItem[] = result.timers || [];
    const now = Date.now();

    if (buttonIndex === 1) {
      // Bouton "+1 Min" : ajoute 1 minute à la session en cours sans modifier durationSeconds
      const updatedTimers = timers.map((t) =>
        t.id === timerId
          ? {
              ...t,
              status: 'running' as const,
              remainingSeconds: 60,
              endTime: now + 60_000,
              ringing: false,
            }
          : t
      );
      chrome.storage.local.set({ timers: updatedTimers });
      return;
    }

    // Bouton "OK, d'accord" : supprime le minuteur s'il est temporaire, sinon le réinitialise
    const target = timers.find((t) => t.id === timerId);
    if (target?.isTemporary) {
      const remainingTimers = timers.filter((t) => t.id !== timerId);
      chrome.storage.local.set({ timers: remainingTimers });
    } else {
      const updatedTimers = timers.map((t) =>
        t.id === timerId
          ? {
              ...t,
              status: 'idle' as const,
              remainingSeconds: t.durationSeconds,
              endTime: null,
              ringing: false,
            }
          : t
      );
      chrome.storage.local.set({ timers: updatedTimers });
    }
  });
});

chrome.notifications.onClosed.addListener((notificationId) => {
  if (!notificationId.startsWith(NOTIF_PREFIX)) return;
  const timerId = notificationId.replace(NOTIF_PREFIX, '');
  stopOffscreenAlarmSound();

  chrome.storage.local.get(['timers'], (result) => {
    const timers: TimerItem[] = result.timers || [];
    const target = timers.find((t) => t.id === timerId);
    if (target?.isTemporary && target.status === 'finished') {
      chrome.storage.local.set({
        timers: timers.filter((t) => t.id !== timerId),
      });
    } else {
      const updatedTimers = timers.map((t) =>
        t.id === timerId ? { ...t, ringing: false } : t
      );
      chrome.storage.local.set({ timers: updatedTimers });
    }
  });
});

function finalizeExpiredTimer(timerId: string): void {
  if (finalizingTimerIds.has(timerId)) return;
  finalizingTimerIds.add(timerId);

  chrome.storage.local.get(['timers'], (result) => {
    const timers: TimerItem[] = result.timers || [];
    let finishedTimer: TimerItem | null = null;

    const updatedTimers = timers.map((t) => {
      if (t.id === timerId && t.status === 'running') {
        finishedTimer = t;
        return {
          ...t,
          status: 'finished' as const,
          remainingSeconds: 0,
          endTime: null,
          ringing: true,
        };
      }
      return t;
    });

    if (finishedTimer !== null) {
      const targetTimer = finishedTimer as TimerItem;
      chrome.storage.local.set({ timers: updatedTimers }, () => {
        finalizingTimerIds.delete(timerId);
        updateActionBadge(updatedTimers);

        void triggerOffscreenAlarmSound(
          targetTimer.soundId || 'digital',
          Boolean(targetTimer.repeatAlarm)
        );

        chrome.notifications.create(`${NOTIF_PREFIX}${timerId}`, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: 'KronoTab — Minuteur terminé !',
          message: `La session « ${targetTimer.label} » est terminée.`,
          priority: 2,
          requireInteraction: true,
          buttons: [{ title: "OK, d'accord" }, { title: '+1 Min' }],
        });
      });
    } else {
      finalizingTimerIds.delete(timerId);
    }
  });
}

// ============================================================================
// 7. Moteur centralisé de synchronisation bidirectionnelle Zenbase (Realtime + Delta + Push-Only)
// ============================================================================

async function getStoredAuthSession(): Promise<StoredAuthSession | null> {
  const res = await chrome.storage.local.get([AUTH_SESSION_KEY]);
  const raw = res[AUTH_SESSION_KEY] as StoredAuthSession | null | undefined;
  return raw && raw.token && raw.user?.id ? raw : null;
}

function getCurrentSyncMode(): 'realtime' | 'adaptive_polling' | 'idle' {
  if (realtimeConnected) return 'realtime';
  if (activeUiPorts.size > 0) return 'adaptive_polling';
  return 'idle';
}

function getDesiredPeriodicSyncMinutes(): number {
  if (realtimeConnected) {
    return SYNC_PERIOD_MINUTES_REALTIME;
  }
  if (activeUiPorts.size > 0) {
    return SYNC_PERIOD_MINUTES_FALLBACK_ACTIVE;
  }
  return SYNC_PERIOD_MINUTES_IDLE;
}

async function ensurePeriodicSyncAlarm(enabled: boolean): Promise<void> {
  if (!chrome.alarms) return;
  if (!enabled) {
    currentSyncAlarmPeriodMinutes = null;
    await chrome.alarms.clear(ZENBASE_SYNC_ALARM);
    await chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
    return;
  }

  const targetMinutes = getDesiredPeriodicSyncMinutes();
  const existing = await chrome.alarms.get(ZENBASE_SYNC_ALARM);
  if (
    existing &&
    currentSyncAlarmPeriodMinutes === targetMinutes &&
    existing.periodInMinutes === targetMinutes
  ) {
    return;
  }

  currentSyncAlarmPeriodMinutes = targetMinutes;
  chrome.alarms.create(ZENBASE_SYNC_ALARM, {
    delayInMinutes: targetMinutes,
    periodInMinutes: targetMinutes,
  });
}

function stopRealtimeSubscription(options?: { disconnectSocket?: boolean }): void {
  if (realtimeUnsubscribe) {
    try {
      realtimeUnsubscribe();
    } catch {
      // ignore
    }
    realtimeUnsubscribe = null;
  }
  if (realtimeStatusUnsubscribe) {
    try {
      realtimeStatusUnsubscribe();
    } catch {
      // ignore
    }
    realtimeStatusUnsubscribe = null;
  }
  if (options?.disconnectSocket !== false) {
    clearSharedZenbaseClient();
  }
  realtimeActiveKey = null;
  realtimeConnected = false;
  realtimeReconnectFailures = 0;
}

async function handleRealtimeDbEvent(
  event: ZenbaseRealtimeDbEvent<RemoteSyncDomainDoc>
): Promise<void> {
  const session = await getStoredAuthSession();
  const settings = await readSyncSettings();
  if (!session || !settings.autoSync) return;

  if (
    event.event === 'record.deleted' ||
    event.event === 'collection.deleted'
  ) {
    void triggerZenbaseSync({
      manual: false,
      mode: 'full',
      reason: 'realtime_delete',
    });
    return;
  }

  if (!event.record) return;

  try {
    const result = await applyRealtimeRemoteDoc({
      session,
      rawRecord: event.record,
      onBeforeApplyRemote: () => {
        isApplyingRemoteWrite = true;
        suppressRemoteEchoUntil = Date.now() + 900;
      },
      onAfterApplyRemote: () => {
        isApplyingRemoteWrite = false;
        suppressRemoteEchoUntil = Date.now() + 900;
      },
    });

    if (result.ignoredEcho) {
      return;
    }

    if (result.applied) {
      await writeSyncState({
        status: 'synced',
        lastSyncedAt: Date.now(),
        lastError: null,
        userId: session.user.id,
        realtimeConnected,
        syncMode: getCurrentSyncMode(),
      });
    }

    // Conflit bidirectionnel détecté lors de la fusion : programmer un push différé pour ce seul domaine
    if (result.needsPush && result.domain) {
      pendingDirtyDomains.add(result.domain);
      scheduleDebouncedSyncPush();
    }
  } catch (err) {
    console.warn('[KronoTab Sync] Erreur application événement Realtime:', err);
  }
}

async function ensureRealtimeSubscription(
  session: StoredAuthSession,
  settings: ZenbaseSyncSettings
): Promise<void> {
  if (
    !settings.autoSync ||
    activeUiPorts.size === 0 ||
    !isZenbaseConfigured(DEFAULT_ZENBASE_CONFIG)
  ) {
    if (realtimeActiveKey !== null) {
      stopRealtimeSubscription();
    }
    return;
  }

  if (Date.now() < realtimeUnavailableUntil) {
    return;
  }

  const targetKey = `${session.user.id}::${session.token}`;
  if (realtimeActiveKey === targetKey && (realtimeConnected || realtimeConnectingPromise)) {
    return;
  }

  if (realtimeActiveKey && realtimeActiveKey !== targetKey) {
    stopRealtimeSubscription();
  }

  if (realtimeConnectingPromise) {
    return realtimeConnectingPromise;
  }

  realtimeConnectingPromise = (async () => {
    try {
      const client = getSharedZenbaseClient(DEFAULT_ZENBASE_CONFIG, session.token);

      if (realtimeStatusUnsubscribe) {
        realtimeStatusUnsubscribe();
      }
      realtimeStatusUnsubscribe = client.realtime.onStatusChange(
        (status: ZenbaseRealtimeStatus) => {
          const wasConnected = realtimeConnected;
          realtimeConnected = status === 'connected';

          if (status === 'connected') {
            realtimeReconnectFailures = 0;
          } else if (status === 'error' || status === 'reconnecting') {
            realtimeReconnectFailures += 1;
            // Éviter toute boucle de reconnexion infinie si le serveur Realtime est indisponible
            if (realtimeReconnectFailures >= 3) {
              realtimeUnavailableUntil = Date.now() + REALTIME_UNAVAILABLE_COOLDOWN_MS;
              stopRealtimeSubscription();
            }
          }

          if (wasConnected !== realtimeConnected) {
            void ensurePeriodicSyncAlarm(true);
            void writeSyncState({
              realtimeConnected,
              syncMode: getCurrentSyncMode(),
            });
          }
        }
      );

      const unsubscribe = await client
        .collection<RemoteSyncDomainDoc>(SYNC_COLLECTION)
        .where('user_id', '==', session.user.id)
        .subscribe((event) => {
          void handleRealtimeDbEvent(event);
        });

      // Vérifier qu'on n'a pas fermé toutes les fenêtres ou changé de session pendant le await
      const latestSession = await getStoredAuthSession();
      if (
        !latestSession ||
        latestSession.token !== session.token ||
        activeUiPorts.size === 0
      ) {
        unsubscribe();
        stopRealtimeSubscription();
        return;
      }

      realtimeUnsubscribe = unsubscribe;
      realtimeActiveKey = targetKey;
      realtimeConnected = client.realtime.getStatus() === 'connected';
      realtimeReconnectFailures = 0;

      await ensurePeriodicSyncAlarm(true);
      await writeSyncState({
        realtimeConnected,
        syncMode: getCurrentSyncMode(),
      });
    } catch (err) {
      // Realtime désactivé côté serveur (403/404) ou hors-ligne : bascule propre en polling delta adaptatif sans spammer /realtime/token
      realtimeUnavailableUntil = Date.now() + REALTIME_UNAVAILABLE_COOLDOWN_MS;
      stopRealtimeSubscription();
      await ensurePeriodicSyncAlarm(true);
      await writeSyncState({
        realtimeConnected: false,
        syncMode: getCurrentSyncMode(),
      });
      console.info(
        '[KronoTab Sync] Realtime indisponible, bascule en polling delta adaptatif:',
        err instanceof Error ? err.message : err
      );
    }
  })().finally(() => {
    realtimeConnectingPromise = null;
  });

  return realtimeConnectingPromise;
}

function clearDebouncedPushTimer(): void {
  if (pushDebounceTimer !== null) {
    clearTimeout(pushDebounceTimer);
    pushDebounceTimer = null;
  }
  debounceFirstQueuedAt = null;
}

function scheduleDebouncedSyncPush(): void {
  const now = Date.now();
  if (debounceFirstQueuedAt === null) {
    debounceFirstQueuedAt = now;
  }

  const elapsed = now - debounceFirstQueuedAt;
  const remainingMaxWait = Math.max(0, SYNC_MAX_WAIT_MS - elapsed);
  const delayMs = Math.min(SYNC_DEBOUNCE_MS, remainingMaxWait);

  if (pushDebounceTimer !== null) {
    clearTimeout(pushDebounceTimer);
  }
  pushDebounceTimer = setTimeout(() => {
    clearDebouncedPushTimer();
    void triggerZenbaseSync({
      manual: false,
      mode: 'push_only',
      reason: 'debounced_push',
    });
  }, delayMs);

  // Filet de sécurité MV3 : si le service worker se met en veille avant le timeout, l'alarme prend le relais
  if (chrome.alarms) {
    chrome.alarms.create(ZENBASE_SYNC_PUSH_ALARM, {
      when: now + SYNC_PUSH_ALARM_DELAY_MS,
    });
  }
}

async function restorePersistedDirtyDomains(): Promise<void> {
  try {
    const res = await chrome.storage.local.get([SYNC_META_KEY]);
    const meta = normalizeSyncMeta(res[SYNC_META_KEY], null);
    for (const d of meta.pendingDirtyDomains) {
      pendingDirtyDomains.add(d);
    }
  } catch {
    // ignore
  }
}

async function triggerZenbaseSync(options: {
  manual?: boolean;
  mode?: 'auto' | 'full' | 'delta' | 'push_only';
  reason?: string;
}): Promise<{
  ok: boolean;
  error: string | null;
  pulledDomains: SyncDomain[];
  pushedDomains: SyncDomain[];
}> {
  const session = await getStoredAuthSession();
  if (!session) {
    stopRealtimeSubscription();
    await ensurePeriodicSyncAlarm(false);
    await writeSyncState({
      ...DEFAULT_ZENBASE_SYNC_STATE,
      status: 'idle',
      userId: null,
      realtimeConnected: false,
      syncMode: 'idle',
    });
    return {
      ok: false,
      error: 'Aucun compte connecté.',
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  const settings = await readSyncSettings();
  if (!settings.autoSync && !options.manual) {
    stopRealtimeSubscription();
    await ensurePeriodicSyncAlarm(false);
    await writeSyncState({
      status: 'paused',
      userId: session.user.id,
      pendingDomains: Array.from(pendingDirtyDomains),
      realtimeConnected: false,
      syncMode: 'idle',
    });
    return {
      ok: true,
      error: null,
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  const requestedMode: 'auto' | 'full' | 'delta' | 'push_only' = options.manual
    ? 'full'
    : options.mode ?? 'auto';

  // Restaurer d'éventuels domaines dirty persistés après un réveil du Service Worker
  if (pendingDirtyDomains.size === 0) {
    await restorePersistedDirtyDomains();
  }

  // Cooldown anti-rafales pour les pulls automatiques sans modification locale
  const now = Date.now();
  if (
    !options.manual &&
    requestedMode !== 'push_only' &&
    requestedMode !== 'full' &&
    pendingDirtyDomains.size === 0 &&
    now - lastAutoPullAttemptAt < MIN_AUTO_PULL_INTERVAL_MS
  ) {
    return {
      ok: true,
      error: null,
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  // En mode push_only, inutile de réveiller la chaîne réseau s'il n'y a rien à pousser
  if (requestedMode === 'push_only' && pendingDirtyDomains.size === 0) {
    if (chrome.alarms) {
      void chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
    }
    return {
      ok: true,
      error: null,
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  if (isSyncInFlight) {
    syncQueued = true;
    // Conserver le mode le plus complet demandé pendant l'exécution en cours
    if (requestedMode === 'full') {
      syncQueuedMode = 'full';
    } else if (requestedMode === 'delta' && syncQueuedMode === 'push_only') {
      syncQueuedMode = 'delta';
    } else if (syncQueuedMode !== 'full' && syncQueuedMode !== 'delta') {
      syncQueuedMode = requestedMode;
    }
    return {
      ok: true,
      error: null,
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  isSyncInFlight = true;
  if (requestedMode !== 'push_only') {
    lastAutoPullAttemptAt = now;
  }
  if (options.manual) {
    // Une synchro manuelle autorise une nouvelle tentative Realtime si activée côté dashboard
    realtimeUnavailableUntil = 0;
  }
  if (chrome.alarms) {
    void chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
  }
  if (settings.autoSync) {
    await ensurePeriodicSyncAlarm(true);
  }

  const dirtySnapshot = new Set<SyncDomain>(pendingDirtyDomains);
  pendingDirtyDomains.clear();

  await writeSyncState({
    status: 'syncing',
    lastError: null,
    userId: session.user.id,
    pendingDomains: Array.from(dirtySnapshot),
    realtimeConnected,
    syncMode: getCurrentSyncMode(),
  });

  try {
    const outcome = await runBidirectionalSync({
      session,
      dirtyDomains: dirtySnapshot,
      mode: requestedMode,
      realtimeConnected,
      onBeforeApplyRemote: () => {
        isApplyingRemoteWrite = true;
        suppressRemoteEchoUntil = Date.now() + 900;
      },
      onAfterApplyRemote: () => {
        isApplyingRemoteWrite = false;
        suppressRemoteEchoUntil = Date.now() + 900;
      },
    });

    if (outcome.unauthorized) {
      stopRealtimeSubscription();
      await markSessionVerified(null);
      await ensurePeriodicSyncAlarm(false);
      await chrome.storage.local.set({ [AUTH_SESSION_KEY]: null });
      await writeSyncState({
        status: 'error',
        lastError: outcome.error,
        pendingDomains: [],
        userId: null,
        realtimeConnected: false,
        syncMode: 'idle',
      });
      return outcome;
    }

    if (!outcome.ok) {
      // Conserver les domaines non poussés dans la file d'attente
      for (const d of dirtySnapshot) {
        if (!outcome.pushedDomains.includes(d)) {
          pendingDirtyDomains.add(d);
        }
      }
      await writeSyncState({
        status: outcome.offline ? 'offline' : 'error',
        lastError: outcome.error,
        pendingDomains: Array.from(pendingDirtyDomains),
        userId: session.user.id,
        realtimeConnected,
        syncMode: getCurrentSyncMode(),
      });
      return outcome;
    }

    // Une fois la baseline synchronisée, s'assurer que Realtime est abonné si une UI est ouverte
    if (settings.autoSync && activeUiPorts.size > 0) {
      void ensureRealtimeSubscription(session, settings);
    }

    await writeSyncState({
      status: settings.autoSync ? 'synced' : 'paused',
      lastSyncedAt: Date.now(),
      lastError: null,
      pendingDomains: Array.from(pendingDirtyDomains),
      userId: session.user.id,
      realtimeConnected,
      syncMode: getCurrentSyncMode(),
    });
    return outcome;
  } catch (err) {
    for (const d of dirtySnapshot) {
      pendingDirtyDomains.add(d);
    }
    const message =
      err instanceof Error ? err.message : 'Erreur de synchronisation.';
    await writeSyncState({
      status: 'error',
      lastError: message,
      pendingDomains: Array.from(pendingDirtyDomains),
      userId: session.user.id,
      realtimeConnected,
      syncMode: getCurrentSyncMode(),
    });
    return {
      ok: false,
      error: message,
      pulledDomains: [],
      pushedDomains: [],
    };
  } finally {
    isSyncInFlight = false;
    if (syncQueued) {
      const nextMode = syncQueuedMode;
      syncQueued = false;
      syncQueuedMode = 'auto';
      if (nextMode === 'push_only') {
        scheduleDebouncedSyncPush();
      } else {
        void triggerZenbaseSync({
          manual: nextMode === 'full',
          mode: nextMode,
          reason: 'queued',
        });
      }
    }
  }
}

// Présence des fenêtres UI (SidePanel, Kanban, Timer, Account) :
// Active Realtime quand au moins une fenêtre est ouverte, et relâche la connexion en veille.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KRONOTAB_UI_PORT_NAME) return;

  const wasIdle = activeUiPorts.size === 0;
  activeUiPorts.add(port);

  if (uiIdleDisconnectTimer !== null) {
    clearTimeout(uiIdleDisconnectTimer);
    uiIdleDisconnectTimer = null;
  }

  if (wasIdle) {
    void (async () => {
      const [session, settings] = await Promise.all([
        getStoredAuthSession(),
        readSyncSettings(),
      ]);
      if (!session || !settings.autoSync) return;

      await ensurePeriodicSyncAlarm(true);
      void ensureRealtimeSubscription(session, settings);
      void triggerZenbaseSync({
        manual: false,
        mode: 'delta',
        reason: 'ui_open',
      });
    })();
  }

  port.onDisconnect.addListener(() => {
    activeUiPorts.delete(port);
    if (activeUiPorts.size > 0) return;

    // Si des modifications locales sont encore dans le debounce, les pousser immédiatement avant mise en veille
    if (pendingDirtyDomains.size > 0) {
      clearDebouncedPushTimer();
      void triggerZenbaseSync({
        manual: false,
        mode: 'push_only',
        reason: 'ui_close_flush',
      });
    }

    uiIdleDisconnectTimer = setTimeout(() => {
      uiIdleDisconnectTimer = null;
      if (activeUiPorts.size > 0) return;

      stopRealtimeSubscription();
      void (async () => {
        const [session, settings] = await Promise.all([
          getStoredAuthSession(),
          readSyncSettings(),
        ]);
        if (session && settings.autoSync) {
          await ensurePeriodicSyncAlarm(true);
          await writeSyncState({
            realtimeConnected: false,
            syncMode: 'idle',
          });
        }
      })();
    }, UI_IDLE_DISCONNECT_GRACE_MS);
  });
});

// Suivi des changements locaux dans chrome.storage.local pour synchro bidirectionnelle automatique
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;

  // Changement de session (connexion / changement de compte / déconnexion)
  if (AUTH_SESSION_KEY in changes) {
    const prevSession = changes[AUTH_SESSION_KEY].oldValue as
      | StoredAuthSession
      | null
      | undefined;
    const nextSession = changes[AUTH_SESSION_KEY].newValue as
      | StoredAuthSession
      | null
      | undefined;

    if (!nextSession || !nextSession.token) {
      // Déconnexion : on coupe Realtime et la synchro en conservant toutes les données locales intactes
      clearDebouncedPushTimer();
      pendingDirtyDomains.clear();
      realtimeUnavailableUntil = 0;
      stopRealtimeSubscription();
      void ensurePeriodicSyncAlarm(false);
      void writeSyncState({
        ...DEFAULT_ZENBASE_SYNC_STATE,
        status: 'idle',
        userId: null,
        realtimeConnected: false,
        syncMode: 'idle',
      });
      return;
    }

    // Même utilisateur et même token (simple mise à jour de profil/avatar) : ne pas relancer de synchro globale
    if (
      prevSession &&
      prevSession.user?.id === nextSession.user.id &&
      prevSession.token === nextSession.token
    ) {
      return;
    }

    // Connexion ou changement de compte : réinitialise la file héritée et lance une synchro complète
    clearDebouncedPushTimer();
    pendingDirtyDomains.clear();
    realtimeUnavailableUntil = 0;
    lastAutoPullAttemptAt = 0;
    stopRealtimeSubscription();
    void readSyncSettings().then((settings) => {
      if (settings.autoSync) {
        void ensurePeriodicSyncAlarm(true);
        void triggerZenbaseSync({
          manual: false,
          mode: 'full',
          reason: 'auth_login',
        });
      } else {
        void writeSyncState({
          status: 'paused',
          userId: nextSession.user.id,
          realtimeConnected: false,
          syncMode: 'idle',
        });
      }
    });
    return;
  }

  // Activation / mise en pause manuelle de la synchro automatique
  if (SYNC_SETTINGS_KEY in changes) {
    const nextSettings = {
      ...DEFAULT_ZENBASE_SYNC_SETTINGS,
      ...((changes[SYNC_SETTINGS_KEY].newValue as Partial<ZenbaseSyncSettings>) ||
        {}),
    };
    void getStoredAuthSession().then((session) => {
      if (!session) return;
      if (nextSettings.autoSync) {
        realtimeUnavailableUntil = 0;
        void ensurePeriodicSyncAlarm(true);
        void ensureRealtimeSubscription(session, nextSettings);
        void triggerZenbaseSync({
          manual: false,
          mode: 'delta',
          reason: 'autosync_enabled',
        });
      } else {
        clearDebouncedPushTimer();
        stopRealtimeSubscription();
        void ensurePeriodicSyncAlarm(false);
        void writeSyncState({
          status: 'paused',
          userId: session.user.id,
          realtimeConnected: false,
          syncMode: 'idle',
        });
      }
    });
    return;
  }

  // Ignorer nos propres écritures issues d'un pull distant ou d'un événement Realtime
  if (isApplyingRemoteWrite || Date.now() < suppressRemoteEchoUntil) {
    return;
  }

  const touchedKeys = SYNCED_STORAGE_KEYS.filter((k) => k in changes);
  if (touchedKeys.length === 0) return;

  void (async () => {
    const [session, settings, stored] = await Promise.all([
      getStoredAuthSession(),
      readSyncSettings(),
      chrome.storage.local.get([
        SYNC_META_KEY,
        'kanbans',
        'kanbanTemplates',
        'themeSettings',
        'isTabBarPinned',
      ]),
    ]);

    const meta = normalizeSyncMeta(
      stored[SYNC_META_KEY],
      session?.user.id ?? null
    );
    const trackDeletions = Boolean(session?.user.id || meta.userId);
    const dirtyNow = new Set<SyncDomain>();

    for (const key of touchedKeys) {
      const change = changes[key];
      const didChange = recordLocalStorageDiff(
        meta,
        key as SyncedStorageKey,
        change.oldValue,
        change.newValue,
        trackDeletions
      );
      if (!didChange) continue;

      const domain = storageKeyToDomain(key);
      if (!domain) continue;

      // Vérifie que la nouvelle valeur diffère réellement du dernier hash synchronisé
      let payloadForHash: unknown = change.newValue;
      if (domain === 'kanbans') {
        payloadForHash = {
          boards: Array.isArray(stored.kanbans)
            ? stored.kanbans.filter(
                (b: { id?: string; isSystemTodosBoard?: boolean }) =>
                  b && b.id !== TODOS_KANBAN_BOARD_ID && !b.isSystemTodosBoard
              )
            : [],
          templates: Array.isArray(stored.kanbanTemplates)
            ? stored.kanbanTemplates
            : [],
        };
      } else if (domain === 'preferences') {
        payloadForHash = {
          themeSettings: stored.themeSettings ?? DEFAULT_THEME_SETTINGS,
          isTabBarPinned:
            typeof stored.isTabBarPinned === 'boolean'
              ? stored.isTabBarPinned
              : true,
        };
      }

      const newHash = computeDomainHash(domain, payloadForHash);
      if (newHash !== meta.lastSyncedHashes[domain]) {
        dirtyNow.add(domain);
      }
    }

    if (session && dirtyNow.size > 0) {
      const mergedPending = new Set<SyncDomain>([
        ...meta.pendingDirtyDomains,
        ...pendingDirtyDomains,
        ...dirtyNow,
      ]);
      meta.pendingDirtyDomains = Array.from(mergedPending);
    }

    await chrome.storage.local.set({ [SYNC_META_KEY]: meta });

    if (dirtyNow.size === 0 || !session) return;

    for (const d of dirtyNow) {
      pendingDirtyDomains.add(d);
    }

    if (settings.autoSync) {
      await writeSyncState({
        pendingDomains: Array.from(pendingDirtyDomains),
        userId: session.user.id,
      });
      scheduleDebouncedSyncPush();
    } else {
      await writeSyncState({
        status: 'paused',
        pendingDomains: Array.from(pendingDirtyDomains),
        userId: session.user.id,
      });
    }
  })();
});

// Messages inter-fenêtres (synchronisation manuelle ou à la demande)
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (message.type === 'ZENBASE_SYNC_NOW') {
    const manual = Boolean(message.manual);
    void triggerZenbaseSync({
      manual,
      mode: manual ? 'full' : 'delta',
      reason: manual ? 'manual' : 'message',
    }).then((result) => sendResponse(result));
    return true;
  }
  return false;
});

// Démarrage de Chrome : relance l'alarme adaptative et une synchro delta initiale si un compte est connecté
chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    const session = await getStoredAuthSession();
    const settings = await readSyncSettings();
    if (session && settings.autoSync) {
      await restorePersistedDirtyDomains();
      await ensurePeriodicSyncAlarm(true);
      void triggerZenbaseSync({
        manual: false,
        mode: 'delta',
        reason: 'startup',
      });
    }
  })();
});

// Bootstrap à l'activation du Service Worker
void (async () => {
  const session = await getStoredAuthSession();
  const settings = await readSyncSettings();
  if (session && settings.autoSync) {
    await restorePersistedDirtyDomains();
    await ensurePeriodicSyncAlarm(true);
    // Si des modifications locales avaient été mises en attente avant mise en veille du SW, les pousser
    if (pendingDirtyDomains.size > 0) {
      scheduleDebouncedSyncPush();
    }
  }
})();
