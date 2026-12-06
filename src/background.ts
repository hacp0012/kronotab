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
  SyncCollectionName,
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
  ALL_SYNC_COLLECTIONS,
  AnyRemoteSyncDoc,
  SYNCED_STORAGE_KEYS,
  SYNC_META_KEY,
  SYNC_SETTINGS_KEY,
  SyncedStorageKey,
  applyRealtimeEntityEvent,
  diffStorageChangeToOutbox,
  getOrCreateSyncClientId,
  getOutboxStats,
  normalizeSyncMeta,
  readSyncSettings,
  runGranularSync,
  writeSyncState,
} from './shared/zenbaseSyncEngine';

export const ALARM_PREFIX = 'kronotab_timer_';
export const BADGE_TICK_ALARM = 'kronotab_badge_tick';
export const NOTIF_PREFIX = 'kronotab_notif__';
export const ZENBASE_SYNC_ALARM = 'kronotab_zenbase_sync';
export const ZENBASE_SYNC_PUSH_ALARM = 'kronotab_zenbase_sync_push';

const AUTH_SESSION_KEY = 'zenbaseAuthSession';
const SYNC_DISCRETE_DEBOUNCE_MS = 400; // Quasi-instantané pour todos, kanban, timers, préférences
const SYNC_DISCRETE_MAX_WAIT_MS = 2_000;
const SYNC_NOTES_DEBOUNCE_MS = 2_000; // Regroupe la frappe continue dans le Notepad
const SYNC_NOTES_MAX_WAIT_MS = 10_000;
const SYNC_PUSH_ALARM_DELAY_MS = 30_000; // Filet de sécurité MV3 si le SW s'endort avant le timer
const MIN_AUTO_PULL_INTERVAL_MS = 30_000; // Cooldown anti-rafales entre rattrapages delta
const REALTIME_UNAVAILABLE_COOLDOWN_MS = 5 * 60 * 1000; // Backoff 5 min avant nouvelle tentative WS si serveur Realtime indisponible
const UI_IDLE_DISCONNECT_GRACE_MS = 15_000; // Délai avant fermeture WS après fermeture de la dernière fenêtre UI

let isApplyingRemoteWrite = false;
let suppressRemoteEchoUntil = 0;
let isSyncInFlight = false;
let syncQueued = false;
let syncQueuedMode: 'auto' | 'full' | 'delta' | 'push_only' = 'auto';
let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let debounceFirstQueuedAt: number | null = null;
let lastAutoPullAttemptAt = 0;

// Files de sérialisation pour éviter toute race condition sur chrome.storage.local
let realtimeApplyChain: Promise<void> = Promise.resolve();
let localChangeChain: Promise<void> = Promise.resolve();

// État de la connexion Realtime SDK v1.5.0 multiplexée (8 collections) et présence UI
const activeUiPorts = new Set<chrome.runtime.Port>();
let uiIdleDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
let realtimeUnsubscribers: Array<() => void> = [];
let realtimeStatusUnsubscribe: (() => void) | null = null;
let realtimeActiveKey: string | null = null;
let realtimeConnected = false;
let realtimeHadDisconnect = false;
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
    // Plus de polling périodique : nettoyer toute alarme héritée d'une ancienne version
    void chrome.alarms.clear(ZENBASE_SYNC_ALARM);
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
// 7. Moteur centralisé de synchronisation granulaire Zenbase (8 collections + Realtime + Outbox)
// ============================================================================

async function getStoredAuthSession(): Promise<StoredAuthSession | null> {
  const res = await chrome.storage.local.get([AUTH_SESSION_KEY]);
  const raw = res[AUTH_SESSION_KEY] as StoredAuthSession | null | undefined;
  return raw && raw.token && raw.user?.id ? raw : null;
}

async function readCurrentOutboxStats(): Promise<{
  count: number;
  domains: import('./shared/types').SyncDomain[];
}> {
  try {
    const res = await chrome.storage.local.get([SYNC_META_KEY]);
    const meta = normalizeSyncMeta(res[SYNC_META_KEY], null);
    return getOutboxStats(meta);
  } catch {
    return { count: 0, domains: [] };
  }
}

function getCurrentSyncMode(): 'realtime' | 'adaptive_polling' | 'idle' {
  if (realtimeConnected) return 'realtime';
  return 'idle';
}

async function clearLegacyPeriodicSyncAlarm(): Promise<void> {
  if (!chrome.alarms) return;
  await chrome.alarms.clear(ZENBASE_SYNC_ALARM);
}

function stopRealtimeSubscription(options?: {
  disconnectSocket?: boolean;
}): void {
  for (const unsub of realtimeUnsubscribers) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  realtimeUnsubscribers = [];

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
  realtimeHadDisconnect = false;
  realtimeReconnectFailures = 0;
}

function enqueueRealtimeDbEvent(
  collection: SyncCollectionName,
  event: ZenbaseRealtimeDbEvent<AnyRemoteSyncDoc>
): void {
  realtimeApplyChain = realtimeApplyChain
    .then(() => handleRealtimeDbEvent(collection, event))
    .catch((err) => {
      console.warn(
        `[KronoTab Sync] Erreur file Realtime (${collection}):`,
        err
      );
    });
}

async function handleRealtimeDbEvent(
  collection: SyncCollectionName,
  event: ZenbaseRealtimeDbEvent<AnyRemoteSyncDoc>
): Promise<void> {
  const session = await getStoredAuthSession();
  const settings = await readSyncSettings();
  if (!session || !settings.autoSync) return;

  if (event.event === 'collection.deleted') {
    void triggerZenbaseSync({
      manual: false,
      mode: 'full',
      reason: 'realtime_collection_deleted',
    });
    return;
  }

  if (event.event !== 'record.deleted' && !event.record) return;

  try {
    const result = await applyRealtimeEntityEvent({
      session,
      collection,
      eventName: event.event,
      record: event.record,
      recordId: event.record_id,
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
      const stats = await readCurrentOutboxStats();
      await writeSyncState({
        status: 'synced',
        lastSyncedAt: Date.now(),
        lastError: null,
        pendingDomains: stats.domains,
        pendingMutationsCount: stats.count,
        userId: session.user.id,
        realtimeConnected,
        syncMode: getCurrentSyncMode(),
      });
    }

    // Si une carte/tâche est arrivée avant son tableau/liste parent, pull ciblé du parent
    if (result.missingParentCollections.length > 0) {
      void triggerZenbaseSync({
        manual: false,
        mode: 'delta',
        collections: result.missingParentCollections,
        reason: 'realtime_missing_parent',
      });
    }
  } catch (err) {
    console.warn(
      `[KronoTab Sync] Erreur application événement Realtime (${collection}):`,
      err
    );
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
  if (
    realtimeActiveKey === targetKey &&
    (realtimeConnected || realtimeConnectingPromise)
  ) {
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
      const client = getSharedZenbaseClient(
        DEFAULT_ZENBASE_CONFIG,
        session.token
      );

      if (realtimeStatusUnsubscribe) {
        realtimeStatusUnsubscribe();
      }
      realtimeStatusUnsubscribe = client.realtime.onStatusChange(
        (status: ZenbaseRealtimeStatus) => {
          const wasConnected = realtimeConnected;
          realtimeConnected = status === 'connected';

          if (status === 'connected') {
            realtimeReconnectFailures = 0;
            // Rattrapage delta unique après une reconnexion réseau WebSocket (aucun polling en continu)
            if (realtimeHadDisconnect) {
              realtimeHadDisconnect = false;
              void triggerZenbaseSync({
                manual: false,
                mode: 'delta',
                reason: 'realtime_reconnected',
              });
            }
          } else if (status === 'error' || status === 'reconnecting') {
            realtimeHadDisconnect = true;
            realtimeReconnectFailures += 1;
            if (realtimeReconnectFailures >= 3) {
              realtimeUnavailableUntil =
                Date.now() + REALTIME_UNAVAILABLE_COOLDOWN_MS;
              stopRealtimeSubscription();
            }
          }

          if (wasConnected !== realtimeConnected) {
            void writeSyncState({
              realtimeConnected,
              syncMode: getCurrentSyncMode(),
            });
          }
        }
      );

      // Abonnement multiplexé sur les 8 collections via 1 seule connexion WebSocket
      const unsubscribers = await Promise.all(
        ALL_SYNC_COLLECTIONS.map((collection) =>
          client
            .collection<AnyRemoteSyncDoc>(collection)
            .where('user_id', '==', session.user.id)
            .subscribe((event) => {
              enqueueRealtimeDbEvent(collection, event);
            })
        )
      );

      // Vérifier qu'on n'a pas fermé toutes les fenêtres ou changé de session pendant le await
      const latestSession = await getStoredAuthSession();
      if (
        !latestSession ||
        latestSession.token !== session.token ||
        activeUiPorts.size === 0
      ) {
        for (const unsub of unsubscribers) {
          try {
            unsub();
          } catch {
            // ignore
          }
        }
        stopRealtimeSubscription();
        return;
      }

      realtimeUnsubscribers = unsubscribers;
      realtimeActiveKey = targetKey;
      realtimeConnected = client.realtime.getStatus() === 'connected';
      realtimeReconnectFailures = 0;

      await writeSyncState({
        realtimeConnected,
        syncMode: getCurrentSyncMode(),
      });
    } catch (err) {
      // Realtime indisponible : aucun polling BDD lancé en arrière-plan (nouvelle tentative WS au backoff ou clic manuel)
      realtimeUnavailableUntil = Date.now() + REALTIME_UNAVAILABLE_COOLDOWN_MS;
      stopRealtimeSubscription();
      await writeSyncState({
        realtimeConnected: false,
        syncMode: getCurrentSyncMode(),
      });
      console.info(
        '[KronoTab Sync] WebSocket Realtime indisponible (aucun polling lancé):',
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

function scheduleDebouncedSyncPush(useLongDebounce = false): void {
  const now = Date.now();
  if (debounceFirstQueuedAt === null) {
    debounceFirstQueuedAt = now;
  }

  const targetDebounce = useLongDebounce
    ? SYNC_NOTES_DEBOUNCE_MS
    : SYNC_DISCRETE_DEBOUNCE_MS;
  const maxWait = useLongDebounce
    ? SYNC_NOTES_MAX_WAIT_MS
    : SYNC_DISCRETE_MAX_WAIT_MS;
  const elapsed = now - debounceFirstQueuedAt;
  const remainingMaxWait = Math.max(0, maxWait - elapsed);
  const delayMs = Math.min(targetDebounce, remainingMaxWait);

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

  // Filet de sécurité MV3 : si le service worker s'endort avant le timeout, l'alarme prend le relais
  if (chrome.alarms) {
    chrome.alarms.create(ZENBASE_SYNC_PUSH_ALARM, {
      when: now + SYNC_PUSH_ALARM_DELAY_MS,
    });
  }
}

async function triggerZenbaseSync(options: {
  manual?: boolean;
  mode?: 'auto' | 'full' | 'delta' | 'push_only';
  collections?: SyncCollectionName[];
  reason?: string;
}): Promise<{
  ok: boolean;
  error: string | null;
  pulledCollections: SyncCollectionName[];
  pushedCount: number;
}> {
  const session = await getStoredAuthSession();
  if (!session) {
    stopRealtimeSubscription();
    await clearLegacyPeriodicSyncAlarm();
    if (chrome.alarms) {
      await chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
    }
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
      pulledCollections: [],
      pushedCount: 0,
    };
  }

  const settings = await readSyncSettings();
  const outboxStats = await readCurrentOutboxStats();

  if (!settings.autoSync && !options.manual) {
    stopRealtimeSubscription();
    await clearLegacyPeriodicSyncAlarm();
    await writeSyncState({
      status: 'paused',
      userId: session.user.id,
      pendingDomains: outboxStats.domains,
      pendingMutationsCount: outboxStats.count,
      realtimeConnected: false,
      syncMode: 'idle',
    });
    return {
      ok: true,
      error: null,
      pulledCollections: [],
      pushedCount: 0,
    };
  }

  const requestedMode: 'auto' | 'full' | 'delta' | 'push_only' = options.manual
    ? 'full'
    : options.mode ?? 'auto';

  // Cooldown anti-rafales pour les pulls automatiques sans modification locale
  const now = Date.now();
  if (
    !options.manual &&
    !options.collections &&
    requestedMode !== 'push_only' &&
    requestedMode !== 'full' &&
    outboxStats.count === 0 &&
    now - lastAutoPullAttemptAt < MIN_AUTO_PULL_INTERVAL_MS
  ) {
    return {
      ok: true,
      error: null,
      pulledCollections: [],
      pushedCount: 0,
    };
  }

  // En mode push_only, inutile de réveiller la chaîne réseau s'il n'y a rien dans l'outbox
  if (requestedMode === 'push_only' && outboxStats.count === 0) {
    if (chrome.alarms) {
      void chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
    }
    return {
      ok: true,
      error: null,
      pulledCollections: [],
      pushedCount: 0,
    };
  }

  if (isSyncInFlight) {
    syncQueued = true;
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
      pulledCollections: [],
      pushedCount: 0,
    };
  }

  isSyncInFlight = true;
  if (requestedMode !== 'push_only') {
    lastAutoPullAttemptAt = now;
  }
  if (options.manual) {
    realtimeUnavailableUntil = 0;
  }
  if (chrome.alarms) {
    void chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
  }

  await writeSyncState({
    status: 'syncing',
    lastError: null,
    userId: session.user.id,
    pendingDomains: outboxStats.domains,
    pendingMutationsCount: outboxStats.count,
    realtimeConnected,
    syncMode: getCurrentSyncMode(),
  });

  try {
    const outcome = await runGranularSync({
      session,
      mode: requestedMode,
      collections: options.collections,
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
      await clearLegacyPeriodicSyncAlarm();
      if (chrome.alarms) {
        await chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
      }
      await chrome.storage.local.set({ [AUTH_SESSION_KEY]: null });
      await writeSyncState({
        status: 'error',
        lastError: outcome.error,
        pendingDomains: [],
        pendingMutationsCount: 0,
        userId: null,
        realtimeConnected: false,
        syncMode: 'idle',
      });
      return outcome;
    }

    const latestStats = await readCurrentOutboxStats();

    if (!outcome.ok) {
      await writeSyncState({
        status: outcome.offline ? 'offline' : 'error',
        lastError: outcome.error,
        pendingDomains: latestStats.domains,
        pendingMutationsCount: latestStats.count,
        userId: session.user.id,
        realtimeConnected,
        syncMode: getCurrentSyncMode(),
      });
      return outcome;
    }

    if (settings.autoSync && activeUiPorts.size > 0) {
      void ensureRealtimeSubscription(session, settings);
    }

    await writeSyncState({
      status: settings.autoSync ? 'synced' : 'paused',
      lastSyncedAt: Date.now(),
      lastError: null,
      pendingDomains: latestStats.domains,
      pendingMutationsCount: latestStats.count,
      userId: session.user.id,
      realtimeConnected,
      syncMode: getCurrentSyncMode(),
    });

    // Si de nouvelles frappes ont été ajoutées à l'outbox pendant le cycle, programmer un push rapide
    if (settings.autoSync && latestStats.count > 0) {
      scheduleDebouncedSyncPush(false);
    }

    return outcome;
  } catch (err) {
    const latestStats = await readCurrentOutboxStats();
    const message =
      err instanceof Error ? err.message : 'Erreur de synchronisation.';
    await writeSyncState({
      status: 'error',
      lastError: message,
      pendingDomains: latestStats.domains,
      pendingMutationsCount: latestStats.count,
      userId: session.user.id,
      realtimeConnected,
      syncMode: getCurrentSyncMode(),
    });
    return {
      ok: false,
      error: message,
      pulledCollections: [],
      pushedCount: 0,
    };
  } finally {
    isSyncInFlight = false;
    if (syncQueued) {
      const nextMode = syncQueuedMode;
      syncQueued = false;
      syncQueuedMode = 'auto';
      if (nextMode === 'push_only') {
        scheduleDebouncedSyncPush(false);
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
    const wsWasAlreadyOpen = realtimeConnected;
    void (async () => {
      const [session, settings] = await Promise.all([
        getStoredAuthSession(),
        readSyncSettings(),
      ]);
      if (!session || !settings.autoSync) return;

      void ensureRealtimeSubscription(session, settings);

      // Rattrapage delta uniquement si le WebSocket était réellement déconnecté (0 GET si réouvert dans les 15s de grâce)
      if (!wsWasAlreadyOpen) {
        void triggerZenbaseSync({
          manual: false,
          mode: 'delta',
          reason: 'ui_open_after_disconnect',
        });
      } else {
        // Si le WS était déjà connecté, ne pousser que d'éventuelles mutations locales en attente (0 GET)
        const stats = await readCurrentOutboxStats();
        if (stats.count > 0) {
          void triggerZenbaseSync({
            manual: false,
            mode: 'push_only',
            reason: 'ui_open_flush',
          });
        }
      }
    })();
  }

  port.onDisconnect.addListener(() => {
    activeUiPorts.delete(port);
    if (activeUiPorts.size > 0) return;

    // Si des mutations locales sont encore dans l'outbox, les pousser immédiatement avant mise en veille
    void readCurrentOutboxStats().then((stats) => {
      if (stats.count > 0) {
        clearDebouncedPushTimer();
        void triggerZenbaseSync({
          manual: false,
          mode: 'push_only',
          reason: 'ui_close_flush',
        });
      }
    });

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
          await writeSyncState({
            realtimeConnected: false,
            syncMode: 'idle',
          });
        }
      })();
    }, UI_IDLE_DISCONNECT_GRACE_MS);
  });
});

// Suivi granulaire des changements locaux dans chrome.storage.local -> Outbox par entité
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
      // Déconnexion : coupe Realtime et la synchro en conservant toutes les données locales intactes
      clearDebouncedPushTimer();
      realtimeUnavailableUntil = 0;
      stopRealtimeSubscription();
      void clearLegacyPeriodicSyncAlarm();
      if (chrome.alarms) {
        void chrome.alarms.clear(ZENBASE_SYNC_PUSH_ALARM);
      }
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

    // Connexion ou changement de compte : chargement initial unique (avec isolation si changement de compte)
    clearDebouncedPushTimer();
    realtimeUnavailableUntil = 0;
    lastAutoPullAttemptAt = 0;
    stopRealtimeSubscription();
    void readSyncSettings().then((settings) => {
      if (settings.autoSync) {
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
      ...((changes[SYNC_SETTINGS_KEY]
        .newValue as Partial<ZenbaseSyncSettings>) || {}),
    };
    void getStoredAuthSession().then((session) => {
      if (!session) return;
      if (nextSettings.autoSync) {
        realtimeUnavailableUntil = 0;
        void ensureRealtimeSubscription(session, nextSettings);
        void triggerZenbaseSync({
          manual: false,
          mode: 'delta',
          reason: 'autosync_enabled',
        });
      } else {
        clearDebouncedPushTimer();
        stopRealtimeSubscription();
        void clearLegacyPeriodicSyncAlarm();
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

  // Capturer le snapshot synchrone de changes avant d'entrer dans la chaîne asynchrone
  const capturedChanges: Array<{
    key: SyncedStorageKey;
    oldValue: unknown;
    newValue: unknown;
  }> = touchedKeys.map((k) => ({
    key: k,
    oldValue: changes[k].oldValue,
    newValue: changes[k].newValue,
  }));

  localChangeChain = localChangeChain
    .then(async () => {
      const [session, settings, stored, clientId] = await Promise.all([
        getStoredAuthSession(),
        readSyncSettings(),
        chrome.storage.local.get([
          SYNC_META_KEY,
          'themeSettings',
          'isTabBarPinned',
        ]),
        getOrCreateSyncClientId(),
      ]);

      const meta = normalizeSyncMeta(
        stored[SYNC_META_KEY],
        session?.user.id ?? null
      );
      let anyChanged = false;
      let hasNoteMutation = false;
      let hasDiscreteMutation = false;

      for (const { key, oldValue, newValue } of capturedChanges) {
        const diff = diffStorageChangeToOutbox({
          meta,
          key,
          oldValue,
          newValue,
          currentLocalRaw: stored,
          userId: session?.user.id ?? null,
          clientId,
        });
        if (diff.changed) {
          anyChanged = true;
          if (diff.hasNoteMutation) hasNoteMutation = true;
          if (diff.hasDiscreteMutation) hasDiscreteMutation = true;
        }
      }

      if (!anyChanged) return;

      await chrome.storage.local.set({ [SYNC_META_KEY]: meta });

      if (!session) return;

      const stats = getOutboxStats(meta);
      if (settings.autoSync) {
        await writeSyncState({
          pendingDomains: stats.domains,
          pendingMutationsCount: stats.count,
          userId: session.user.id,
        });
        // Debounce long (2s) uniquement s'il s'agit exclusivement d'une édition de note
        scheduleDebouncedSyncPush(hasNoteMutation && !hasDiscreteMutation);
      } else {
        await writeSyncState({
          status: 'paused',
          pendingDomains: stats.domains,
          pendingMutationsCount: stats.count,
          userId: session.user.id,
        });
      }
    })
    .catch((err) => {
      console.warn('[KronoTab Sync] Erreur détection changement local:', err);
    });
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

// Démarrage de Chrome : 0 requête GET en veille (on nettoie les anciennes alarmes et on ne pousse que d'éventuelles mutations locales restées en outbox)
chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await clearLegacyPeriodicSyncAlarm();
    const session = await getStoredAuthSession();
    const settings = await readSyncSettings();
    if (session && settings.autoSync) {
      const stats = await readCurrentOutboxStats();
      if (stats.count > 0) {
        scheduleDebouncedSyncPush(false);
      }
    }
  })();
});

// Bootstrap à l'activation du Service Worker (0 polling périodique)
void (async () => {
  await clearLegacyPeriodicSyncAlarm();
  const session = await getStoredAuthSession();
  const settings = await readSyncSettings();
  if (session && settings.autoSync) {
    const stats = await readCurrentOutboxStats();
    // Si des mutations locales étaient restées en attente avant mise en veille du SW, les pousser
    if (stats.count > 0) {
      scheduleDebouncedSyncPush(false);
    }
  }
})();
