import {
  DEFAULT_KANBANS,
  DEFAULT_KANBAN_TEMPLATES,
  DEFAULT_NOTES,
  DEFAULT_THEME_SETTINGS,
  DEFAULT_TIMERS,
  DEFAULT_TODO_LISTS,
  DEFAULT_ZENBASE_CONFIG,
  DEFAULT_ZENBASE_SYNC_SETTINGS,
  DEFAULT_ZENBASE_SYNC_STATE,
  KanbanBoard,
  KanbanTemplate,
  NoteItem,
  StoredAuthSession,
  SyncDomain,
  TODOS_KANBAN_BOARD_ID,
  ThemeSettings,
  TimerItem,
  TodoList,
  TodoTask,
  ZenbaseSyncSettings,
  ZenbaseSyncState,
} from './types';
import {
  getSharedZenbaseClient,
  isZenbaseConfigured,
} from './zenbaseClient';

export const SYNC_COLLECTION = 'user_sync_data';
export const SYNC_STATE_KEY = 'zenbaseSyncState';
export const SYNC_SETTINGS_KEY = 'zenbaseSyncSettings';
export const SYNC_META_KEY = 'zenbaseSyncMeta';
export const SYNC_CLIENT_ID_KEY = 'zenbaseSyncClientId';

export const SYNCED_STORAGE_KEYS = [
  'notes',
  'todoLists',
  'kanbans',
  'kanbanTemplates',
  'timers',
  'themeSettings',
  'isTabBarPinned',
] as const;

export type SyncedStorageKey = (typeof SYNCED_STORAGE_KEYS)[number];

export const ALL_SYNC_DOMAINS: SyncDomain[] = [
  'notes',
  'todos',
  'kanbans',
  'timers',
  'preferences',
];

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 jours
const DELTA_PULL_SKEW_MS = 5_000; // Marge de dérive d'horloge pour les requêtes delta
const DEFAULT_PULL_CACHE_TTL_MS = 2 * 60 * 1000; // 2 min : évite un GET avant chaque push local
const DEFAULT_FULL_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 h : réconciliation complète de sécurité

let cachedSyncClientId: string | null = null;

export async function getOrCreateSyncClientId(): Promise<string> {
  if (cachedSyncClientId) return cachedSyncClientId;
  try {
    const res = await chrome.storage.local.get([SYNC_CLIENT_ID_KEY]);
    if (typeof res[SYNC_CLIENT_ID_KEY] === 'string' && res[SYNC_CLIENT_ID_KEY]) {
      cachedSyncClientId = res[SYNC_CLIENT_ID_KEY] as string;
      return cachedSyncClientId;
    }
  } catch {
    // ignore
  }
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `kt_${crypto.randomUUID()}`
      : `kt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  cachedSyncClientId = generated;
  try {
    await chrome.storage.local.set({ [SYNC_CLIENT_ID_KEY]: generated });
  } catch {
    // ignore
  }
  return generated;
}

export interface SyncPreferencesPayload {
  themeSettings: ThemeSettings;
  isTabBarPinned: boolean;
}

export interface SyncDomainMeta {
  /** Horodatages par identifiant d'élément (ou champ pour preferences / taskId pour todos) */
  updatedAt: Record<string, number>;
  /** Horodatages de suppression par identifiant (tombstones) */
  tombstones: Record<string, number>;
}

export interface SyncMetaStore {
  userId: string | null;
  domains: Record<SyncDomain, SyncDomainMeta>;
  lastSyncedHashes: Partial<Record<SyncDomain, string>>;
  /** Dernier pull complet (tous domaines) réussi pour cet utilisateur */
  lastFullPullAt: number;
  /** Dernier pull (complet ou delta) réussi */
  lastPullAt: number;
  /** Plus grand horodatage distant (`sync_ts` / `updated_at`) observé pour les pulls delta */
  lastRemoteMaxSyncTs: number;
  /** Indique si les documents distants portent le champ `sync_ts` (évite toute ambiguïté avec `updated_at`) */
  supportsDeltaSyncTs: boolean;
  /** File persistée des domaines locaux en attente de push (survit au sommeil du Service Worker MV3) */
  pendingDirtyDomains: SyncDomain[];
}

export interface RemoteSyncDomainDoc {
  user_id: string;
  domain: SyncDomain;
  payload: unknown;
  item_updated_at: Record<string, number>;
  tombstones: Record<string, number>;
  updated_at: number;
  sync_ts?: number;
  client_id?: string;
}

export function createEmptyDomainMeta(): SyncDomainMeta {
  return { updatedAt: {}, tombstones: {} };
}

export function createEmptySyncMeta(userId: string | null = null): SyncMetaStore {
  return {
    userId,
    domains: {
      notes: createEmptyDomainMeta(),
      todos: createEmptyDomainMeta(),
      kanbans: createEmptyDomainMeta(),
      timers: createEmptyDomainMeta(),
      preferences: createEmptyDomainMeta(),
    },
    lastSyncedHashes: {},
    lastFullPullAt: 0,
    lastPullAt: 0,
    lastRemoteMaxSyncTs: 0,
    supportsDeltaSyncTs: true,
    pendingDirtyDomains: [],
  };
}

export function normalizeSyncMeta(
  raw: unknown,
  fallbackUserId: string | null = null
): SyncMetaStore {
  const base = createEmptySyncMeta(fallbackUserId);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<SyncMetaStore>;
  base.userId = typeof obj.userId === 'string' ? obj.userId : fallbackUserId;
  if (obj.lastSyncedHashes && typeof obj.lastSyncedHashes === 'object') {
    base.lastSyncedHashes = { ...obj.lastSyncedHashes };
  }
  if (typeof obj.lastFullPullAt === 'number' && Number.isFinite(obj.lastFullPullAt)) {
    base.lastFullPullAt = obj.lastFullPullAt;
  }
  if (typeof obj.lastPullAt === 'number' && Number.isFinite(obj.lastPullAt)) {
    base.lastPullAt = obj.lastPullAt;
  }
  if (
    typeof obj.lastRemoteMaxSyncTs === 'number' &&
    Number.isFinite(obj.lastRemoteMaxSyncTs)
  ) {
    base.lastRemoteMaxSyncTs = obj.lastRemoteMaxSyncTs;
  }
  if (typeof obj.supportsDeltaSyncTs === 'boolean') {
    base.supportsDeltaSyncTs = obj.supportsDeltaSyncTs;
  }
  if (Array.isArray(obj.pendingDirtyDomains)) {
    base.pendingDirtyDomains = Array.from(
      new Set(
        obj.pendingDirtyDomains.filter((d): d is SyncDomain =>
          ALL_SYNC_DOMAINS.includes(d as SyncDomain)
        )
      )
    );
  }
  if (obj.domains && typeof obj.domains === 'object') {
    for (const domain of ALL_SYNC_DOMAINS) {
      const dm = obj.domains[domain];
      if (dm && typeof dm === 'object') {
        base.domains[domain] = {
          updatedAt:
            dm.updatedAt && typeof dm.updatedAt === 'object'
              ? { ...dm.updatedAt }
              : {},
          tombstones:
            dm.tombstones && typeof dm.tombstones === 'object'
              ? { ...dm.tombstones }
              : {},
        };
      }
    }
  }
  return base;
}

export function storageKeyToDomain(key: string): SyncDomain | null {
  switch (key) {
    case 'notes':
      return 'notes';
    case 'todoLists':
      return 'todos';
    case 'kanbans':
    case 'kanbanTemplates':
      return 'kanbans';
    case 'timers':
      return 'timers';
    case 'themeSettings':
    case 'isTabBarPinned':
      return 'preferences';
    default:
      return null;
  }
}

export function pruneTombstones(
  tombstones: Record<string, number>,
  now = Date.now()
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [id, ts] of Object.entries(tombstones)) {
    if (typeof ts === 'number' && now - ts < TOMBSTONE_TTL_MS) {
      result[id] = ts;
    }
  }
  return result;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export function filterSyncableKanbans(boards: KanbanBoard[]): KanbanBoard[] {
  return boards.filter(
    (b) => b && b.id !== TODOS_KANBAN_BOARD_ID && !b.isSystemTodosBoard
  );
}

export function filterSyncableTimers(timers: TimerItem[]): TimerItem[] {
  return timers
    .filter((t) => t && !t.isTemporary)
    .map((t) => ({
      ...t,
      // On ne synchronise pas l'état de sonnerie active sur un autre poste
      ringing: false,
    }));
}

function getTimerCanonicalForCompare(timer: TimerItem): unknown {
  return {
    id: timer.id,
    label: timer.label,
    durationSeconds: timer.durationSeconds,
    remainingSeconds: timer.remainingSeconds,
    status: timer.status,
    endTime: timer.endTime,
    soundId: timer.soundId,
    repeatAlarm: Boolean(timer.repeatAlarm),
  };
}

export function computeDomainHash(
  domain: SyncDomain,
  payload: unknown
): string {
  if (domain === 'timers' && Array.isArray(payload)) {
    return stableStringify(
      filterSyncableTimers(payload as TimerItem[]).map(
        getTimerCanonicalForCompare
      )
    );
  }
  return stableStringify(payload);
}

// ============================================================================
// Détection locale des modifications & suppressions (oldValue vs newValue)
// ============================================================================

function collectTaskMap(tasks: TodoTask[], prefix: string): Map<string, TodoTask> {
  const map = new Map<string, TodoTask>();
  for (const task of tasks) {
    if (!task?.id) continue;
    map.set(`${prefix}${task.id}`, task);
  }
  return map;
}

export function recordLocalStorageDiff(
  meta: SyncMetaStore,
  key: SyncedStorageKey,
  oldValue: unknown,
  newValue: unknown,
  trackDeletions: boolean,
  now = Date.now()
): boolean {
  const domain = storageKeyToDomain(key);
  if (!domain) return false;
  const dm = meta.domains[domain];
  let changed = false;

  if (key === 'notes') {
    const oldArr = Array.isArray(oldValue) ? (oldValue as NoteItem[]) : [];
    const newArr = Array.isArray(newValue) ? (newValue as NoteItem[]) : [];
    const oldMap = new Map(oldArr.map((n) => [n.id, n]));
    const newIds = new Set(newArr.map((n) => n.id));

    for (const item of newArr) {
      const prev = oldMap.get(item.id);
      if (!prev || stableStringify(prev) !== stableStringify(item)) {
        dm.updatedAt[item.id] = Math.max(now, item.updatedAt || 0);
        delete dm.tombstones[item.id];
        changed = true;
      }
    }
    if (trackDeletions) {
      for (const prev of oldArr) {
        if (!newIds.has(prev.id)) {
          dm.tombstones[prev.id] = now;
          changed = true;
        }
      }
    }
    return changed;
  }

  if (key === 'todoLists') {
    const oldArr = Array.isArray(oldValue) ? (oldValue as TodoList[]) : [];
    const newArr = Array.isArray(newValue) ? (newValue as TodoList[]) : [];
    const oldMap = new Map(oldArr.map((l) => [l.id, l]));
    const newIds = new Set(newArr.map((l) => l.id));

    for (const list of newArr) {
      const prevList = oldMap.get(list.id);
      const listKey = `list:${list.id}`;
      if (!prevList) {
        dm.updatedAt[listKey] = now;
        delete dm.tombstones[listKey];
        for (const task of list.tasks || []) {
          const taskKey = `task:${list.id}:${task.id}`;
          dm.updatedAt[taskKey] = Math.max(now, task.createdAt || 0);
          delete dm.tombstones[taskKey];
        }
        changed = true;
      } else {
        if (prevList.title !== list.title) {
          dm.updatedAt[listKey] = now;
          changed = true;
        }
        const prevTasks = collectTaskMap(prevList.tasks || [], `task:${list.id}:`);
        const nextTasks = collectTaskMap(list.tasks || [], `task:${list.id}:`);
        for (const [taskKey, task] of nextTasks) {
          const prevTask = prevTasks.get(taskKey);
          if (!prevTask || stableStringify(prevTask) !== stableStringify(task)) {
            dm.updatedAt[taskKey] = now;
            delete dm.tombstones[taskKey];
            changed = true;
          }
        }
        if (trackDeletions) {
          for (const taskKey of prevTasks.keys()) {
            if (!nextTasks.has(taskKey)) {
              dm.tombstones[taskKey] = now;
              changed = true;
            }
          }
        }
      }
    }

    if (trackDeletions) {
      for (const prevList of oldArr) {
        if (!newIds.has(prevList.id)) {
          dm.tombstones[`list:${prevList.id}`] = now;
          changed = true;
        }
      }
    }
    return changed;
  }

  if (key === 'kanbans') {
    const oldArr = filterSyncableKanbans(
      Array.isArray(oldValue) ? (oldValue as KanbanBoard[]) : []
    );
    const newArr = filterSyncableKanbans(
      Array.isArray(newValue) ? (newValue as KanbanBoard[]) : []
    );
    const oldMap = new Map(oldArr.map((b) => [b.id, b]));
    const newIds = new Set(newArr.map((b) => b.id));

    for (const board of newArr) {
      const k = `board:${board.id}`;
      const prev = oldMap.get(board.id);
      if (!prev || stableStringify(prev) !== stableStringify(board)) {
        dm.updatedAt[k] = now;
        delete dm.tombstones[k];
        changed = true;
      }
    }
    if (trackDeletions) {
      for (const prev of oldArr) {
        if (!newIds.has(prev.id)) {
          dm.tombstones[`board:${prev.id}`] = now;
          changed = true;
        }
      }
    }
    return changed;
  }

  if (key === 'kanbanTemplates') {
    const oldArr = Array.isArray(oldValue) ? (oldValue as KanbanTemplate[]) : [];
    const newArr = Array.isArray(newValue) ? (newValue as KanbanTemplate[]) : [];
    const oldMap = new Map(oldArr.map((t) => [t.id, t]));
    const newIds = new Set(newArr.map((t) => t.id));

    for (const tpl of newArr) {
      const k = `tpl:${tpl.id}`;
      const prev = oldMap.get(tpl.id);
      if (!prev || stableStringify(prev) !== stableStringify(tpl)) {
        dm.updatedAt[k] = now;
        delete dm.tombstones[k];
        changed = true;
      }
    }
    if (trackDeletions) {
      for (const prev of oldArr) {
        if (!newIds.has(prev.id)) {
          dm.tombstones[`tpl:${prev.id}`] = now;
          changed = true;
        }
      }
    }
    return changed;
  }

  if (key === 'timers') {
    const oldArr = filterSyncableTimers(
      Array.isArray(oldValue) ? (oldValue as TimerItem[]) : []
    );
    const newArr = filterSyncableTimers(
      Array.isArray(newValue) ? (newValue as TimerItem[]) : []
    );
    const oldMap = new Map(oldArr.map((t) => [t.id, t]));
    const newIds = new Set(newArr.map((t) => t.id));

    for (const timer of newArr) {
      const prev = oldMap.get(timer.id);
      if (
        !prev ||
        stableStringify(getTimerCanonicalForCompare(prev)) !==
          stableStringify(getTimerCanonicalForCompare(timer))
      ) {
        dm.updatedAt[timer.id] = now;
        delete dm.tombstones[timer.id];
        changed = true;
      }
    }
    if (trackDeletions) {
      for (const prev of oldArr) {
        if (!newIds.has(prev.id)) {
          dm.tombstones[prev.id] = now;
          changed = true;
        }
      }
    }
    return changed;
  }

  if (key === 'themeSettings' || key === 'isTabBarPinned') {
    if (stableStringify(oldValue) !== stableStringify(newValue)) {
      dm.updatedAt[key] = now;
      changed = true;
    }
    return changed;
  }

  return false;
}

// ============================================================================
// Fusion bidirectionnelle intelligente (par ID + date la plus récente + tombstones)
// ============================================================================

export interface MergeResult<T> {
  merged: T;
  updatedAt: Record<string, number>;
  tombstones: Record<string, number>;
  localChanged: boolean;
  remoteNeedsPush: boolean;
}

export function mergeItemsById<T extends { id: string }>(params: {
  localItems: T[];
  localMeta: SyncDomainMeta;
  remoteItems: T[] | null;
  remoteUpdatedAt: Record<string, number>;
  remoteTombstones: Record<string, number>;
  keyPrefix?: string;
  getIntrinsicTimestamp?: (item: T) => number;
  sortResult?: (a: T, b: T) => number;
}): MergeResult<T[]> {
  const prefix = params.keyPrefix ?? '';
  const localMap = new Map(params.localItems.map((i) => [i.id, i]));
  const remoteArr = params.remoteItems ?? [];
  const remoteMap = new Map(remoteArr.map((i) => [i.id, i]));

  const allIds: string[] = [];
  const seen = new Set<string>();
  for (const item of params.localItems) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      allIds.push(item.id);
    }
  }
  for (const item of remoteArr) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      allIds.push(item.id);
    }
  }

  const mergedUpdatedAt: Record<string, number> = {
    ...params.remoteUpdatedAt,
    ...params.localMeta.updatedAt,
  };
  const mergedTombstones: Record<string, number> = pruneTombstones({
    ...params.remoteTombstones,
    ...params.localMeta.tombstones,
  });

  // Pour les tombstones présents des deux côtés, garder la suppression la plus récente
  for (const [k, ts] of Object.entries(params.remoteTombstones)) {
    if ((mergedTombstones[k] || 0) < ts) {
      mergedTombstones[k] = ts;
    }
  }

  const mergedItems: T[] = [];

  for (const id of allIds) {
    const key = `${prefix}${id}`;
    const lItem = localMap.get(id);
    const rItem = remoteMap.get(id);

    const lIntrinsic = lItem && params.getIntrinsicTimestamp ? params.getIntrinsicTimestamp(lItem) : 0;
    const rIntrinsic = rItem && params.getIntrinsicTimestamp ? params.getIntrinsicTimestamp(rItem) : 0;
    const lUpd = Math.max(params.localMeta.updatedAt[key] || 0, lIntrinsic);
    const rUpd = Math.max(params.remoteUpdatedAt[key] || 0, rIntrinsic);
    const lDel = params.localMeta.tombstones[key] || 0;
    const rDel = params.remoteTombstones[key] || 0;
    const maxDel = Math.max(lDel, rDel);
    const maxUpd = Math.max(lUpd, rUpd);

    if (lItem && rItem) {
      if (maxDel > maxUpd) {
        mergedTombstones[key] = maxDel;
        continue;
      }
      const winner = lUpd > rUpd ? lItem : rItem;
      mergedItems.push(winner);
      mergedUpdatedAt[key] = maxUpd;
      delete mergedTombstones[key];
    } else if (lItem && !rItem) {
      if (rDel > lUpd) {
        mergedTombstones[key] = rDel;
        continue;
      }
      mergedItems.push(lItem);
      if (lUpd > 0) mergedUpdatedAt[key] = lUpd;
      delete mergedTombstones[key];
    } else if (!lItem && rItem) {
      if (lDel > rUpd) {
        mergedTombstones[key] = lDel;
        continue;
      }
      mergedItems.push(rItem);
      if (rUpd > 0) mergedUpdatedAt[key] = rUpd;
      delete mergedTombstones[key];
    }
  }

  if (params.sortResult) {
    mergedItems.sort(params.sortResult);
  }

  const localChanged =
    stableStringify(mergedItems) !== stableStringify(params.localItems);
  const remoteNeedsPush =
    params.remoteItems === null ||
    stableStringify(mergedItems) !== stableStringify(remoteArr) ||
    stableStringify(mergedTombstones) !==
      stableStringify(pruneTombstones(params.remoteTombstones));

  return {
    merged: mergedItems,
    updatedAt: mergedUpdatedAt,
    tombstones: mergedTombstones,
    localChanged,
    remoteNeedsPush,
  };
}

export function mergeTodoListsSmart(
  localLists: TodoList[],
  localMeta: SyncDomainMeta,
  remoteLists: TodoList[] | null,
  remoteUpdatedAt: Record<string, number>,
  remoteTombstones: Record<string, number>
): MergeResult<TodoList[]> {
  const localMap = new Map(localLists.map((l) => [l.id, l]));
  const remoteArr = remoteLists ?? [];
  const remoteMap = new Map(remoteArr.map((l) => [l.id, l]));

  const allListIds: string[] = [];
  const seen = new Set<string>();
  for (const l of localLists) {
    if (!seen.has(l.id)) {
      seen.add(l.id);
      allListIds.push(l.id);
    }
  }
  for (const l of remoteArr) {
    if (!seen.has(l.id)) {
      seen.add(l.id);
      allListIds.push(l.id);
    }
  }

  const mergedUpdatedAt: Record<string, number> = {
    ...remoteUpdatedAt,
    ...localMeta.updatedAt,
  };
  const mergedTombstones: Record<string, number> = pruneTombstones({
    ...remoteTombstones,
    ...localMeta.tombstones,
  });
  for (const [k, ts] of Object.entries(remoteTombstones)) {
    if ((mergedTombstones[k] || 0) < ts) {
      mergedTombstones[k] = ts;
    }
  }

  const mergedLists: TodoList[] = [];

  for (const listId of allListIds) {
    const listKey = `list:${listId}`;
    const lList = localMap.get(listId);
    const rList = remoteMap.get(listId);

    const lUpd = localMeta.updatedAt[listKey] || 0;
    const rUpd = remoteUpdatedAt[listKey] || 0;
    const lDel = localMeta.tombstones[listKey] || 0;
    const rDel = remoteTombstones[listKey] || 0;
    const maxDel = Math.max(lDel, rDel);
    const maxUpd = Math.max(lUpd, rUpd);

    if (lList && rList) {
      if (maxDel > maxUpd) {
        mergedTombstones[listKey] = maxDel;
        continue;
      }
      const taskMerge = mergeItemsById<TodoTask>({
        localItems: lList.tasks || [],
        localMeta,
        remoteItems: rList.tasks || [],
        remoteUpdatedAt,
        remoteTombstones,
        keyPrefix: `task:${listId}:`,
        getIntrinsicTimestamp: (t) => t.createdAt || 0,
      });
      Object.assign(mergedUpdatedAt, taskMerge.updatedAt);
      Object.assign(mergedTombstones, taskMerge.tombstones);
      mergedLists.push({
        id: listId,
        title: lUpd > rUpd ? lList.title : rList.title,
        tasks: taskMerge.merged,
      });
      mergedUpdatedAt[listKey] = maxUpd;
      delete mergedTombstones[listKey];
    } else if (lList && !rList) {
      if (rDel > lUpd) {
        mergedTombstones[listKey] = rDel;
        continue;
      }
      mergedLists.push(lList);
      delete mergedTombstones[listKey];
    } else if (!lList && rList) {
      if (lDel > rUpd) {
        mergedTombstones[listKey] = lDel;
        continue;
      }
      mergedLists.push(rList);
      delete mergedTombstones[listKey];
    }
  }

  // Toujours garantir au moins une liste locale
  const finalLists = mergedLists.length > 0 ? mergedLists : DEFAULT_TODO_LISTS;
  const localChanged =
    stableStringify(finalLists) !== stableStringify(localLists);
  const remoteNeedsPush =
    remoteLists === null ||
    stableStringify(finalLists) !== stableStringify(remoteArr) ||
    stableStringify(mergedTombstones) !==
      stableStringify(pruneTombstones(remoteTombstones));

  return {
    merged: finalLists,
    updatedAt: mergedUpdatedAt,
    tombstones: mergedTombstones,
    localChanged,
    remoteNeedsPush,
  };
}

export function mergePreferencesSmart(
  localPrefs: SyncPreferencesPayload,
  localMeta: SyncDomainMeta,
  remotePrefs: SyncPreferencesPayload | null,
  remoteUpdatedAt: Record<string, number>
): MergeResult<SyncPreferencesPayload> {
  const mergedUpdatedAt: Record<string, number> = {
    ...remoteUpdatedAt,
    ...localMeta.updatedAt,
  };

  if (!remotePrefs) {
    return {
      merged: localPrefs,
      updatedAt: mergedUpdatedAt,
      tombstones: {},
      localChanged: false,
      remoteNeedsPush: true,
    };
  }

  const lThemeUpd = localMeta.updatedAt.themeSettings || 0;
  const rThemeUpd = remoteUpdatedAt.themeSettings || 0;
  const themeSettings =
    lThemeUpd > rThemeUpd
      ? localPrefs.themeSettings
      : remotePrefs.themeSettings ?? localPrefs.themeSettings;
  mergedUpdatedAt.themeSettings = Math.max(lThemeUpd, rThemeUpd);

  const lPinUpd = localMeta.updatedAt.isTabBarPinned || 0;
  const rPinUpd = remoteUpdatedAt.isTabBarPinned || 0;
  const isTabBarPinned =
    lPinUpd > rPinUpd
      ? localPrefs.isTabBarPinned
      : typeof remotePrefs.isTabBarPinned === 'boolean'
      ? remotePrefs.isTabBarPinned
      : localPrefs.isTabBarPinned;
  mergedUpdatedAt.isTabBarPinned = Math.max(lPinUpd, rPinUpd);

  const merged: SyncPreferencesPayload = { themeSettings, isTabBarPinned };
  return {
    merged,
    updatedAt: mergedUpdatedAt,
    tombstones: {},
    localChanged: stableStringify(merged) !== stableStringify(localPrefs),
    remoteNeedsPush: stableStringify(merged) !== stableStringify(remotePrefs),
  };
}

// ============================================================================
// Exécution complète d'un cycle de synchronisation bidirectionnelle
// ============================================================================

export function parseRemoteDoc(raw: unknown): RemoteSyncDomainDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const data =
    rec.data && typeof rec.data === 'object'
      ? (rec.data as Record<string, unknown>)
      : rec;
  const domain = data.domain as SyncDomain | undefined;
  const userId = typeof data.user_id === 'string' ? data.user_id : '';
  if (!userId || !domain || !ALL_SYNC_DOMAINS.includes(domain)) return null;

  const updatedAt = typeof data.updated_at === 'number' ? data.updated_at : 0;
  const syncTs =
    typeof data.sync_ts === 'number' && Number.isFinite(data.sync_ts)
      ? data.sync_ts
      : undefined;

  return {
    user_id: userId,
    domain,
    payload: data.payload,
    item_updated_at:
      data.item_updated_at && typeof data.item_updated_at === 'object'
        ? (data.item_updated_at as Record<string, number>)
        : {},
    tombstones:
      data.tombstones && typeof data.tombstones === 'object'
        ? (data.tombstones as Record<string, number>)
        : {},
    updated_at: updatedAt,
    sync_ts: syncTs,
    client_id: typeof data.client_id === 'string' ? data.client_id : undefined,
  };
}

function isAuthErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('unauthenticated') ||
    lower.includes('token') ||
    lower.includes('expir')
  );
}

function isNetworkErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('abort') ||
    lower.includes('timeout') ||
    lower.includes('load failed') ||
    lower.includes('err_')
  );
}

export interface BidirectionalSyncOutcome {
  ok: boolean;
  offline: boolean;
  unauthorized: boolean;
  error: string | null;
  pulledDomains: SyncDomain[];
  pushedDomains: SyncDomain[];
  strategy?: 'push_only' | 'delta' | 'full' | 'account_switch' | 'noop';
}

export interface DomainPushEntry {
  domain: SyncDomain;
  doc: RemoteSyncDomainDoc;
  hash: string;
}

export interface AccountSwitchPlan {
  localUpdates: Record<string, unknown>;
  meta: SyncMetaStore;
  domainsToPush: DomainPushEntry[];
  pulledDomains: SyncDomain[];
}

function getRemoteDocSyncTs(doc: RemoteSyncDomainDoc | undefined): number {
  if (!doc) return 0;
  return Math.max(doc.sync_ts || 0, doc.updated_at || 0);
}

export function domainToStorageKeys(domain: SyncDomain): SyncedStorageKey[] {
  switch (domain) {
    case 'notes':
      return ['notes'];
    case 'todos':
      return ['todoLists'];
    case 'kanbans':
      return ['kanbans', 'kanbanTemplates'];
    case 'timers':
      return ['timers'];
    case 'preferences':
      return ['themeSettings', 'isTabBarPinned'];
  }
}

/**
 * Isolation stricte lors d'un changement de compte (Compte A -> Compte B) :
 * - Ne fusionne JAMAIS les données locales du compte précédent dans le nouveau compte.
 * - Ne conserve aucun cache local par compte.
 * - Remplace l'espace local uniquement par les données cloud du nouveau compte
 *   (ou par un espace propre par défaut si le nouveau compte est vide).
 */
export function buildIsolatedAccountSwitchPlan(
  userId: string,
  remoteByDomain: Map<SyncDomain, RemoteSyncDomainDoc>,
  now = Date.now(),
  clientId?: string
): AccountSwitchPlan {
  const meta = createEmptySyncMeta(userId);
  meta.lastFullPullAt = now;
  meta.lastPullAt = now;
  let maxRemoteTs = 0;
  let allHaveSyncTs = true;
  for (const doc of remoteByDomain.values()) {
    maxRemoteTs = Math.max(maxRemoteTs, getRemoteDocSyncTs(doc));
    if (typeof doc.sync_ts !== 'number') {
      allHaveSyncTs = false;
    }
  }
  meta.lastRemoteMaxSyncTs = maxRemoteTs;
  meta.supportsDeltaSyncTs = remoteByDomain.size === 0 || allHaveSyncTs;

  const localUpdates: Record<string, unknown> = {};
  const domainsToPush: DomainPushEntry[] = [];
  const pulledDomains: SyncDomain[] = [];

  // 1. Notes
  {
    const remoteDoc = remoteByDomain.get('notes');
    const remoteNotes =
      Array.isArray(remoteDoc?.payload) && remoteDoc.payload.length > 0
        ? (remoteDoc.payload as NoteItem[])
        : null;
    const finalNotes = remoteNotes ?? DEFAULT_NOTES;
    const updatedAt = remoteDoc?.item_updated_at || {};
    const tombstones = pruneTombstones(remoteDoc?.tombstones || {}, now);
    const hash = computeDomainHash('notes', finalNotes);

    meta.domains.notes = { updatedAt, tombstones };
    if (remoteNotes) {
      meta.lastSyncedHashes.notes = hash;
    }
    localUpdates.notes = finalNotes;
    localUpdates.activeNoteId = finalNotes[0]?.id || '';
    pulledDomains.push('notes');

    if (!remoteNotes) {
      domainsToPush.push({
        domain: 'notes',
        hash,
        doc: {
          user_id: userId,
          domain: 'notes',
          payload: finalNotes,
          item_updated_at: updatedAt,
          tombstones,
          updated_at: now,
          sync_ts: now,
          client_id: clientId,
        },
      });
    }
  }

  // 2. Todos
  {
    const remoteDoc = remoteByDomain.get('todos');
    const remoteLists =
      Array.isArray(remoteDoc?.payload) && remoteDoc.payload.length > 0
        ? (remoteDoc.payload as TodoList[])
        : null;
    const finalLists = remoteLists ?? DEFAULT_TODO_LISTS;
    const updatedAt = remoteDoc?.item_updated_at || {};
    const tombstones = pruneTombstones(remoteDoc?.tombstones || {}, now);
    const hash = computeDomainHash('todos', finalLists);

    meta.domains.todos = { updatedAt, tombstones };
    if (remoteLists) {
      meta.lastSyncedHashes.todos = hash;
    }
    localUpdates.todoLists = finalLists;
    localUpdates.activeTodoListId = finalLists[0]?.id || '';
    pulledDomains.push('todos');

    if (!remoteLists) {
      domainsToPush.push({
        domain: 'todos',
        hash,
        doc: {
          user_id: userId,
          domain: 'todos',
          payload: finalLists,
          item_updated_at: updatedAt,
          tombstones,
          updated_at: now,
          sync_ts: now,
          client_id: clientId,
        },
      });
    }
  }

  // 3. Kanbans & Modèles
  {
    const remoteDoc = remoteByDomain.get('kanbans');
    const remotePayload =
      remoteDoc?.payload && typeof remoteDoc.payload === 'object'
        ? (remoteDoc.payload as {
            boards?: KanbanBoard[];
            templates?: KanbanTemplate[];
          })
        : null;
    const remoteBoards = Array.isArray(remotePayload?.boards)
      ? filterSyncableKanbans(remotePayload.boards)
      : null;
    const remoteTemplates =
      Array.isArray(remotePayload?.templates) &&
      remotePayload.templates.length > 0
        ? remotePayload.templates
        : null;

    const defaultSystemTodosBoard = DEFAULT_KANBANS.find(
      (b) => b.id === TODOS_KANBAN_BOARD_ID || b.isSystemTodosBoard
    );
    const finalBoards = remoteBoards ?? filterSyncableKanbans(DEFAULT_KANBANS);
    const finalTemplates = remoteTemplates ?? DEFAULT_KANBAN_TEMPLATES;
    const updatedAt = remoteDoc?.item_updated_at || {};
    const tombstones = pruneTombstones(remoteDoc?.tombstones || {}, now);
    const syncPayload = { boards: finalBoards, templates: finalTemplates };
    const hash = computeDomainHash('kanbans', syncPayload);

    meta.domains.kanbans = { updatedAt, tombstones };
    if (remoteBoards !== null && remoteTemplates !== null) {
      meta.lastSyncedHashes.kanbans = hash;
    }
    localUpdates.kanbans = defaultSystemTodosBoard
      ? [defaultSystemTodosBoard, ...finalBoards]
      : finalBoards;
    localUpdates.kanbanTemplates = finalTemplates;
    localUpdates.activeKanbanId = TODOS_KANBAN_BOARD_ID;
    pulledDomains.push('kanbans');

    if (remoteBoards === null || remoteTemplates === null) {
      domainsToPush.push({
        domain: 'kanbans',
        hash,
        doc: {
          user_id: userId,
          domain: 'kanbans',
          payload: syncPayload,
          item_updated_at: updatedAt,
          tombstones,
          updated_at: now,
          sync_ts: now,
          client_id: clientId,
        },
      });
    }
  }

  // 4. Timers enregistrés (aucun timer du compte précédent n'est conservé)
  {
    const remoteDoc = remoteByDomain.get('timers');
    const remoteTimers = Array.isArray(remoteDoc?.payload)
      ? filterSyncableTimers(remoteDoc.payload as TimerItem[])
      : null;
    const finalTimers = remoteTimers ?? DEFAULT_TIMERS;
    const updatedAt = remoteDoc?.item_updated_at || {};
    const tombstones = pruneTombstones(remoteDoc?.tombstones || {}, now);
    const hash = computeDomainHash('timers', finalTimers);

    meta.domains.timers = { updatedAt, tombstones };
    if (remoteTimers !== null) {
      meta.lastSyncedHashes.timers = hash;
    }
    localUpdates.timers = finalTimers;
    pulledDomains.push('timers');

    if (remoteTimers === null) {
      domainsToPush.push({
        domain: 'timers',
        hash,
        doc: {
          user_id: userId,
          domain: 'timers',
          payload: finalTimers,
          item_updated_at: updatedAt,
          tombstones,
          updated_at: now,
          sync_ts: now,
          client_id: clientId,
        },
      });
    }
  }

  // 5. Préférences UI
  {
    const remoteDoc = remoteByDomain.get('preferences');
    const remotePrefs =
      remoteDoc?.payload && typeof remoteDoc.payload === 'object'
        ? (remoteDoc.payload as Partial<SyncPreferencesPayload>)
        : null;
    const finalPrefs: SyncPreferencesPayload = {
      themeSettings: remotePrefs?.themeSettings ?? DEFAULT_THEME_SETTINGS,
      isTabBarPinned:
        typeof remotePrefs?.isTabBarPinned === 'boolean'
          ? remotePrefs.isTabBarPinned
          : true,
    };
    const updatedAt = remoteDoc?.item_updated_at || {};
    const hash = computeDomainHash('preferences', finalPrefs);

    meta.domains.preferences = { updatedAt, tombstones: {} };
    if (remotePrefs) {
      meta.lastSyncedHashes.preferences = hash;
    }
    localUpdates.themeSettings = finalPrefs.themeSettings;
    localUpdates.isTabBarPinned = finalPrefs.isTabBarPinned;
    pulledDomains.push('preferences');

    if (!remotePrefs) {
      domainsToPush.push({
        domain: 'preferences',
        hash,
        doc: {
          user_id: userId,
          domain: 'preferences',
          payload: finalPrefs,
          item_updated_at: updatedAt,
          tombstones: {},
          updated_at: now,
          sync_ts: now,
          client_id: clientId,
        },
      });
    }
  }

  return { localUpdates, meta, domainsToPush, pulledDomains };
}

interface SingleDomainMergeOutput {
  localUpdates: Record<string, unknown>;
  localChanged: boolean;
  pushEntry: DomainPushEntry | null;
  hash: string;
}

function mergeSingleDomain(params: {
  domain: SyncDomain;
  localRaw: Record<string, unknown>;
  meta: SyncMetaStore;
  remoteDoc: RemoteSyncDomainDoc | undefined;
  userId: string;
  clientId: string;
  now: number;
}): SingleDomainMergeOutput {
  const { domain, localRaw, meta, remoteDoc, userId, clientId, now } = params;
  const localUpdates: Record<string, unknown> = {};

  if (domain === 'notes') {
    const localNotes: NoteItem[] = Array.isArray(localRaw.notes)
      ? (localRaw.notes as NoteItem[])
      : DEFAULT_NOTES;
    const remoteNotes = Array.isArray(remoteDoc?.payload)
      ? (remoteDoc.payload as NoteItem[])
      : null;

    const merged = mergeItemsById<NoteItem>({
      localItems: localNotes,
      localMeta: meta.domains.notes,
      remoteItems: remoteNotes,
      remoteUpdatedAt: remoteDoc?.item_updated_at || {},
      remoteTombstones: remoteDoc?.tombstones || {},
      getIntrinsicTimestamp: (n) => n.updatedAt || 0,
      sortResult: (a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      },
    });

    const finalNotes = merged.merged.length > 0 ? merged.merged : DEFAULT_NOTES;
    meta.domains.notes = {
      updatedAt: merged.updatedAt,
      tombstones: merged.tombstones,
    };
    const hash = computeDomainHash('notes', finalNotes);

    if (merged.localChanged) {
      localUpdates.notes = finalNotes;
    }

    return {
      localUpdates,
      localChanged: merged.localChanged,
      hash,
      pushEntry: merged.remoteNeedsPush
        ? {
            domain: 'notes',
            hash,
            doc: {
              user_id: userId,
              domain: 'notes',
              payload: finalNotes,
              item_updated_at: merged.updatedAt,
              tombstones: merged.tombstones,
              updated_at: now,
              sync_ts: now,
              client_id: clientId,
            },
          }
        : null,
    };
  }

  if (domain === 'todos') {
    const localLists: TodoList[] = Array.isArray(localRaw.todoLists)
      ? (localRaw.todoLists as TodoList[])
      : DEFAULT_TODO_LISTS;
    const remoteLists = Array.isArray(remoteDoc?.payload)
      ? (remoteDoc.payload as TodoList[])
      : null;

    const merged = mergeTodoListsSmart(
      localLists,
      meta.domains.todos,
      remoteLists,
      remoteDoc?.item_updated_at || {},
      remoteDoc?.tombstones || {}
    );

    meta.domains.todos = {
      updatedAt: merged.updatedAt,
      tombstones: merged.tombstones,
    };
    const hash = computeDomainHash('todos', merged.merged);

    if (merged.localChanged) {
      localUpdates.todoLists = merged.merged;
    }

    return {
      localUpdates,
      localChanged: merged.localChanged,
      hash,
      pushEntry: merged.remoteNeedsPush
        ? {
            domain: 'todos',
            hash,
            doc: {
              user_id: userId,
              domain: 'todos',
              payload: merged.merged,
              item_updated_at: merged.updatedAt,
              tombstones: merged.tombstones,
              updated_at: now,
              sync_ts: now,
              client_id: clientId,
            },
          }
        : null,
    };
  }

  if (domain === 'kanbans') {
    const rawLocalKanbans: KanbanBoard[] = Array.isArray(localRaw.kanbans)
      ? (localRaw.kanbans as KanbanBoard[])
      : DEFAULT_KANBANS;
    const systemTodosBoard = rawLocalKanbans.find(
      (b) => b.id === TODOS_KANBAN_BOARD_ID || b.isSystemTodosBoard
    );
    const syncableLocalKanbans = filterSyncableKanbans(rawLocalKanbans);
    const localTemplates: KanbanTemplate[] = Array.isArray(
      localRaw.kanbanTemplates
    )
      ? (localRaw.kanbanTemplates as KanbanTemplate[])
      : DEFAULT_KANBAN_TEMPLATES;

    const remotePayload =
      remoteDoc?.payload && typeof remoteDoc.payload === 'object'
        ? (remoteDoc.payload as {
            boards?: KanbanBoard[];
            templates?: KanbanTemplate[];
          })
        : null;

    const mergedBoards = mergeItemsById<KanbanBoard>({
      localItems: syncableLocalKanbans,
      localMeta: meta.domains.kanbans,
      remoteItems: Array.isArray(remotePayload?.boards)
        ? filterSyncableKanbans(remotePayload.boards)
        : null,
      remoteUpdatedAt: remoteDoc?.item_updated_at || {},
      remoteTombstones: remoteDoc?.tombstones || {},
      keyPrefix: 'board:',
      getIntrinsicTimestamp: (b) => b.createdAt || 0,
    });

    const mergedTemplates = mergeItemsById<KanbanTemplate>({
      localItems: localTemplates,
      localMeta: meta.domains.kanbans,
      remoteItems: Array.isArray(remotePayload?.templates)
        ? remotePayload.templates
        : null,
      remoteUpdatedAt: remoteDoc?.item_updated_at || {},
      remoteTombstones: remoteDoc?.tombstones || {},
      keyPrefix: 'tpl:',
    });

    const combinedUpdatedAt = {
      ...mergedBoards.updatedAt,
      ...mergedTemplates.updatedAt,
    };
    const combinedTombstones = pruneTombstones({
      ...mergedBoards.tombstones,
      ...mergedTemplates.tombstones,
    });
    const finalTemplates =
      mergedTemplates.merged.length > 0
        ? mergedTemplates.merged
        : DEFAULT_KANBAN_TEMPLATES;

    const syncPayload = {
      boards: mergedBoards.merged,
      templates: finalTemplates,
    };
    meta.domains.kanbans = {
      updatedAt: combinedUpdatedAt,
      tombstones: combinedTombstones,
    };
    const hash = computeDomainHash('kanbans', syncPayload);

    if (mergedBoards.localChanged) {
      localUpdates.kanbans = systemTodosBoard
        ? [systemTodosBoard, ...mergedBoards.merged]
        : mergedBoards.merged;
    }
    if (mergedTemplates.localChanged) {
      localUpdates.kanbanTemplates = finalTemplates;
    }

    const localChanged =
      mergedBoards.localChanged || mergedTemplates.localChanged;
    const remoteNeedsPush =
      mergedBoards.remoteNeedsPush || mergedTemplates.remoteNeedsPush;

    return {
      localUpdates,
      localChanged,
      hash,
      pushEntry: remoteNeedsPush
        ? {
            domain: 'kanbans',
            hash,
            doc: {
              user_id: userId,
              domain: 'kanbans',
              payload: syncPayload,
              item_updated_at: combinedUpdatedAt,
              tombstones: combinedTombstones,
              updated_at: now,
              sync_ts: now,
              client_id: clientId,
            },
          }
        : null,
    };
  }

  if (domain === 'timers') {
    const rawLocalTimers: TimerItem[] = Array.isArray(localRaw.timers)
      ? (localRaw.timers as TimerItem[])
      : DEFAULT_TIMERS;
    const localTempTimers = rawLocalTimers.filter((t) => t && t.isTemporary);
    const localSavedTimers = filterSyncableTimers(rawLocalTimers);

    const remoteTimers = Array.isArray(remoteDoc?.payload)
      ? filterSyncableTimers(remoteDoc.payload as TimerItem[])
      : null;

    const merged = mergeItemsById<TimerItem>({
      localItems: localSavedTimers,
      localMeta: meta.domains.timers,
      remoteItems: remoteTimers,
      remoteUpdatedAt: remoteDoc?.item_updated_at || {},
      remoteTombstones: remoteDoc?.tombstones || {},
    });

    const localRingingIds = new Set(
      rawLocalTimers.filter((t) => t.ringing).map((t) => t.id)
    );
    const finalSavedTimers = merged.merged.map((t) =>
      localRingingIds.has(t.id) ? { ...t, ringing: true } : t
    );

    meta.domains.timers = {
      updatedAt: merged.updatedAt,
      tombstones: merged.tombstones,
    };
    const hash = computeDomainHash('timers', merged.merged);

    if (merged.localChanged) {
      localUpdates.timers = [...finalSavedTimers, ...localTempTimers];
    }

    return {
      localUpdates,
      localChanged: merged.localChanged,
      hash,
      pushEntry: merged.remoteNeedsPush
        ? {
            domain: 'timers',
            hash,
            doc: {
              user_id: userId,
              domain: 'timers',
              payload: merged.merged,
              item_updated_at: merged.updatedAt,
              tombstones: merged.tombstones,
              updated_at: now,
              sync_ts: now,
              client_id: clientId,
            },
          }
        : null,
    };
  }

  // preferences
  const localPrefs: SyncPreferencesPayload = {
    themeSettings:
      (localRaw.themeSettings as ThemeSettings) || DEFAULT_THEME_SETTINGS,
    isTabBarPinned:
      typeof localRaw.isTabBarPinned === 'boolean'
        ? (localRaw.isTabBarPinned as boolean)
        : true,
  };
  const remotePrefs =
    remoteDoc?.payload && typeof remoteDoc.payload === 'object'
      ? (remoteDoc.payload as SyncPreferencesPayload)
      : null;

  const merged = mergePreferencesSmart(
    localPrefs,
    meta.domains.preferences,
    remotePrefs,
    remoteDoc?.item_updated_at || {}
  );

  meta.domains.preferences = {
    updatedAt: merged.updatedAt,
    tombstones: {},
  };
  const hash = computeDomainHash('preferences', merged.merged);

  if (merged.localChanged) {
    localUpdates.themeSettings = merged.merged.themeSettings;
    localUpdates.isTabBarPinned = merged.merged.isTabBarPinned;
  }

  return {
    localUpdates,
    localChanged: merged.localChanged,
    hash,
    pushEntry: merged.remoteNeedsPush
      ? {
          domain: 'preferences',
          hash,
          doc: {
            user_id: userId,
            domain: 'preferences',
            payload: merged.merged,
            item_updated_at: merged.updatedAt,
            tombstones: {},
            updated_at: now,
            sync_ts: now,
            client_id: clientId,
          },
        }
      : null,
  };
}

/**
 * Construit une entrée de push directe depuis l'état local pour un domaine marqué dirty
 * sans nécessiter de requête GET préalable. Retourne `null` si le hash est déjà synchronisé.
 */
function buildLocalDomainPushEntry(params: {
  domain: SyncDomain;
  localRaw: Record<string, unknown>;
  meta: SyncMetaStore;
  userId: string;
  clientId: string;
  now: number;
}): DomainPushEntry | null {
  const { domain, localRaw, meta, userId, clientId, now } = params;
  const dm = meta.domains[domain];
  const tombstones =
    domain === 'preferences' ? {} : pruneTombstones(dm.tombstones, now);

  let payload: unknown;
  if (domain === 'notes') {
    const localNotes: NoteItem[] = Array.isArray(localRaw.notes)
      ? (localRaw.notes as NoteItem[])
      : DEFAULT_NOTES;
    payload = localNotes.length > 0 ? localNotes : DEFAULT_NOTES;
  } else if (domain === 'todos') {
    const localLists: TodoList[] = Array.isArray(localRaw.todoLists)
      ? (localRaw.todoLists as TodoList[])
      : DEFAULT_TODO_LISTS;
    payload = localLists.length > 0 ? localLists : DEFAULT_TODO_LISTS;
  } else if (domain === 'kanbans') {
    const rawLocalKanbans: KanbanBoard[] = Array.isArray(localRaw.kanbans)
      ? (localRaw.kanbans as KanbanBoard[])
      : DEFAULT_KANBANS;
    const localTemplates: KanbanTemplate[] = Array.isArray(
      localRaw.kanbanTemplates
    )
      ? (localRaw.kanbanTemplates as KanbanTemplate[])
      : DEFAULT_KANBAN_TEMPLATES;
    payload = {
      boards: filterSyncableKanbans(rawLocalKanbans),
      templates:
        localTemplates.length > 0 ? localTemplates : DEFAULT_KANBAN_TEMPLATES,
    };
  } else if (domain === 'timers') {
    const rawLocalTimers: TimerItem[] = Array.isArray(localRaw.timers)
      ? (localRaw.timers as TimerItem[])
      : DEFAULT_TIMERS;
    payload = filterSyncableTimers(rawLocalTimers);
  } else {
    payload = {
      themeSettings:
        (localRaw.themeSettings as ThemeSettings) || DEFAULT_THEME_SETTINGS,
      isTabBarPinned:
        typeof localRaw.isTabBarPinned === 'boolean'
          ? (localRaw.isTabBarPinned as boolean)
          : true,
    } satisfies SyncPreferencesPayload;
  }

  const hash = computeDomainHash(domain, payload);
  if (meta.lastSyncedHashes[domain] === hash) {
    return null;
  }

  return {
    domain,
    hash,
    doc: {
      user_id: userId,
      domain,
      payload,
      item_updated_at: dm.updatedAt,
      tombstones,
      updated_at: now,
      sync_ts: now,
      client_id: clientId,
    },
  };
}

async function pushDomainEntriesParallel(params: {
  client: ReturnType<typeof getSharedZenbaseClient>;
  userId: string;
  entries: DomainPushEntry[];
}): Promise<{
  pushedDomains: SyncDomain[];
  pushedHashes: Partial<Record<SyncDomain, string>>;
  pushedMaxSyncTs: number;
  unauthorized: boolean;
  offline: boolean;
  error: string | null;
}> {
  const { client, userId, entries } = params;
  if (entries.length === 0) {
    return {
      pushedDomains: [],
      pushedHashes: {},
      pushedMaxSyncTs: 0,
      unauthorized: false,
      offline: false,
      error: null,
    };
  }

  const results = await Promise.all(
    entries.map(async (entry) => {
      const docId = `${userId}__${entry.domain}`;
      const upsertRes = await client
        .collection<RemoteSyncDomainDoc>(SYNC_COLLECTION)
        .upsert(docId, entry.doc, true);
      return { entry, upsertRes };
    })
  );

  const pushedDomains: SyncDomain[] = [];
  const pushedHashes: Partial<Record<SyncDomain, string>> = {};
  let pushedMaxSyncTs = 0;
  let firstError: string | null = null;
  let unauthorized = false;
  let offline = false;

  for (const { entry, upsertRes } of results) {
    if (upsertRes.error) {
      if (!firstError) {
        firstError = upsertRes.error;
      }
      if (isAuthErrorMessage(upsertRes.error)) {
        unauthorized = true;
      } else if (isNetworkErrorMessage(upsertRes.error)) {
        offline = true;
      }
      continue;
    }
    pushedDomains.push(entry.domain);
    pushedHashes[entry.domain] = entry.hash;
    pushedMaxSyncTs = Math.max(
      pushedMaxSyncTs,
      entry.doc.sync_ts || entry.doc.updated_at || 0
    );
  }

  return {
    pushedDomains,
    pushedHashes,
    pushedMaxSyncTs,
    unauthorized,
    offline,
    error: unauthorized
      ? 'Session expirée, veuillez vous reconnecter.'
      : offline
      ? 'Serveur Zenbase inaccessible (mode hors-ligne).'
      : firstError,
  };
}

/**
 * Applique directement un événement Realtime Zenbase (`record.created` / `record.updated`)
 * sur le domaine concerné sans effectuer de requête HTTP GET supplémentaire.
 */
export async function applyRealtimeRemoteDoc(options: {
  session: StoredAuthSession;
  rawRecord: unknown;
  onBeforeApplyRemote?: () => void;
  onAfterApplyRemote?: () => void;
}): Promise<{
  applied: boolean;
  ignoredEcho: boolean;
  needsPush: boolean;
  domain: SyncDomain | null;
}> {
  const parsed = parseRemoteDoc(options.rawRecord);
  if (!parsed || parsed.user_id !== options.session.user.id) {
    return {
      applied: false,
      ignoredEcho: true,
      needsPush: false,
      domain: null,
    };
  }

  const clientId = await getOrCreateSyncClientId();
  const domainKeys = domainToStorageKeys(parsed.domain);
  const localRaw = await chrome.storage.local.get([
    ...domainKeys,
    SYNC_META_KEY,
  ]);
  const meta = normalizeSyncMeta(localRaw[SYNC_META_KEY], options.session.user.id);

  // Ne pas fusionner un événement d'un autre compte si le switch initial n'est pas terminé
  if (meta.userId && meta.userId !== options.session.user.id) {
    return {
      applied: false,
      ignoredEcho: true,
      needsPush: false,
      domain: parsed.domain,
    };
  }
  meta.userId = options.session.user.id;

  const incomingSyncTs = getRemoteDocSyncTs(parsed);
  const incomingHash = computeDomainHash(parsed.domain, parsed.payload);

  // Écho de notre propre push : ignorer immédiatement (0 écriture, 0 requête)
  if (
    parsed.client_id === clientId &&
    meta.lastSyncedHashes[parsed.domain] === incomingHash
  ) {
    if (incomingSyncTs > meta.lastRemoteMaxSyncTs) {
      meta.lastRemoteMaxSyncTs = incomingSyncTs;
      await chrome.storage.local.set({ [SYNC_META_KEY]: meta });
    }
    return {
      applied: false,
      ignoredEcho: true,
      needsPush: false,
      domain: parsed.domain,
    };
  }

  const now = Date.now();
  const merged = mergeSingleDomain({
    domain: parsed.domain,
    localRaw,
    meta,
    remoteDoc: parsed,
    userId: options.session.user.id,
    clientId,
    now,
  });

  if (incomingSyncTs > meta.lastRemoteMaxSyncTs) {
    meta.lastRemoteMaxSyncTs = incomingSyncTs;
  }
  meta.lastPullAt = now;
  if (!merged.pushEntry) {
    meta.lastSyncedHashes[parsed.domain] = merged.hash;
  }

  if (Object.keys(merged.localUpdates).length > 0) {
    options.onBeforeApplyRemote?.();
    try {
      await chrome.storage.local.set({
        ...merged.localUpdates,
        [SYNC_META_KEY]: meta,
      });
    } finally {
      options.onAfterApplyRemote?.();
    }
  } else {
    await chrome.storage.local.set({ [SYNC_META_KEY]: meta });
  }

  return {
    applied: merged.localChanged,
    ignoredEcho: false,
    needsPush: Boolean(merged.pushEntry),
    domain: parsed.domain,
  };
}

export async function runBidirectionalSync(options: {
  session: StoredAuthSession;
  dirtyDomains?: Set<SyncDomain>;
  mode?: 'auto' | 'full' | 'delta' | 'push_only';
  realtimeConnected?: boolean;
  pullCacheTtlMs?: number;
  fullReconcileIntervalMs?: number;
  onBeforeApplyRemote?: () => void;
  onAfterApplyRemote?: () => void;
}): Promise<BidirectionalSyncOutcome> {
  const {
    session,
    dirtyDomains,
    mode = 'auto',
    realtimeConnected = false,
    pullCacheTtlMs = DEFAULT_PULL_CACHE_TTL_MS,
    fullReconcileIntervalMs = DEFAULT_FULL_RECONCILE_INTERVAL_MS,
  } = options;

  if (!isZenbaseConfigured(DEFAULT_ZENBASE_CONFIG)) {
    return {
      ok: false,
      offline: false,
      unauthorized: false,
      error: 'Configuration Zenbase manquante.',
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  const client = getSharedZenbaseClient(DEFAULT_ZENBASE_CONFIG, session.token);
  const clientId = await getOrCreateSyncClientId();

  // 1. Lire l'état local + métadonnées de synchro
  const localRaw = await chrome.storage.local.get([
    ...SYNCED_STORAGE_KEYS,
    SYNC_META_KEY,
  ]);

  const existingMeta = normalizeSyncMeta(localRaw[SYNC_META_KEY], null);
  const isAccountSwitch = Boolean(
    existingMeta.userId && existingMeta.userId !== session.user.id
  );
  const meta = isAccountSwitch
    ? createEmptySyncMeta(session.user.id)
    : existingMeta;
  meta.userId = session.user.id;

  const now = Date.now();
  const effectiveDirty = new Set<SyncDomain>([
    ...meta.pendingDirtyDomains,
    ...(dirtyDomains ? Array.from(dirtyDomains) : []),
  ]);

  const hasBaseline = meta.lastFullPullAt > 0;
  const pullCacheFresh =
    hasBaseline && now - meta.lastPullAt < pullCacheTtlMs;

  // 2A. Voie rapide PUSH-ONLY (0 requête GET) :
  // Utilisée pour les éditions locales quand Realtime est actif ou que le cache de pull est frais.
  const shouldUsePushOnly =
    !isAccountSwitch &&
    hasBaseline &&
    (mode === 'push_only' ||
      (mode === 'auto' &&
        effectiveDirty.size > 0 &&
        (realtimeConnected || pullCacheFresh)));

  if (shouldUsePushOnly) {
    const entriesToPush: DomainPushEntry[] = [];
    for (const domain of effectiveDirty) {
      const entry = buildLocalDomainPushEntry({
        domain,
        localRaw,
        meta,
        userId: session.user.id,
        clientId,
        now,
      });
      if (entry) {
        entriesToPush.push(entry);
      }
    }

    if (entriesToPush.length === 0) {
      if (meta.pendingDirtyDomains.length > 0) {
        meta.pendingDirtyDomains = [];
        await chrome.storage.local.set({ [SYNC_META_KEY]: meta });
      }
      return {
        ok: true,
        offline: false,
        unauthorized: false,
        error: null,
        pulledDomains: [],
        pushedDomains: [],
        strategy: 'noop',
      };
    }

    const pushOutcome = await pushDomainEntriesParallel({
      client,
      userId: session.user.id,
      entries: entriesToPush,
    });

    for (const d of pushOutcome.pushedDomains) {
      const hash = pushOutcome.pushedHashes[d];
      if (hash) {
        meta.lastSyncedHashes[d] = hash;
      }
      effectiveDirty.delete(d);
    }
    if (pushOutcome.pushedMaxSyncTs > meta.lastRemoteMaxSyncTs) {
      meta.lastRemoteMaxSyncTs = pushOutcome.pushedMaxSyncTs;
    }
    meta.pendingDirtyDomains = Array.from(effectiveDirty);
    await chrome.storage.local.set({ [SYNC_META_KEY]: meta });

    if (pushOutcome.error) {
      return {
        ok: false,
        offline: pushOutcome.offline,
        unauthorized: pushOutcome.unauthorized,
        error: pushOutcome.error,
        pulledDomains: [],
        pushedDomains: pushOutcome.pushedDomains,
        strategy: 'push_only',
      };
    }

    return {
      ok: true,
      offline: false,
      unauthorized: false,
      error: null,
      pulledDomains: [],
      pushedDomains: pushOutcome.pushedDomains,
      strategy: 'push_only',
    };
  }

  // 2B. Choix entre Pull Incrémental (Delta) et Pull Complet (Réconciliation)
  const needsFullPull =
    isAccountSwitch ||
    mode === 'full' ||
    !hasBaseline ||
    meta.lastRemoteMaxSyncTs <= 0 ||
    now - meta.lastFullPullAt > fullReconcileIntervalMs;

  const queryBuilder = client
    .collection<RemoteSyncDomainDoc>(SYNC_COLLECTION)
    .where('user_id', '==', session.user.id);

  if (!needsFullPull) {
    const cursorField = meta.supportsDeltaSyncTs ? 'sync_ts' : 'updated_at';
    const cursorValue = Math.max(0, meta.lastRemoteMaxSyncTs - DELTA_PULL_SKEW_MS);
    queryBuilder.where(cursorField, '>', cursorValue);
  }

  const remoteRes = await queryBuilder.get();

  if (remoteRes.error) {
    if (isAuthErrorMessage(remoteRes.error)) {
      return {
        ok: false,
        offline: false,
        unauthorized: true,
        error: 'Session expirée, veuillez vous reconnecter.',
        pulledDomains: [],
        pushedDomains: [],
      };
    }
    const offline = isNetworkErrorMessage(remoteRes.error);
    return {
      ok: false,
      offline,
      unauthorized: false,
      error: offline
        ? 'Serveur Zenbase inaccessible (mode hors-ligne).'
        : remoteRes.error,
      pulledDomains: [],
      pushedDomains: [],
    };
  }

  const remoteByDomain = new Map<SyncDomain, RemoteSyncDomainDoc>();
  let observedMaxSyncTs = meta.lastRemoteMaxSyncTs;
  let allReturnedHaveSyncTs = true;
  for (const rawDoc of remoteRes.data || []) {
    const parsed = parseRemoteDoc(rawDoc);
    if (parsed) {
      remoteByDomain.set(parsed.domain, parsed);
      observedMaxSyncTs = Math.max(observedMaxSyncTs, getRemoteDocSyncTs(parsed));
      if (typeof parsed.sync_ts !== 'number') {
        allReturnedHaveSyncTs = false;
      }
    }
  }

  // Changement vers un autre compte (Compte A -> Compte B) : isolation stricte sans fusion ni cache local par compte
  if (isAccountSwitch) {
    const plan = buildIsolatedAccountSwitchPlan(
      session.user.id,
      remoteByDomain,
      now,
      clientId
    );

    options.onBeforeApplyRemote?.();
    try {
      await chrome.storage.local.set({
        ...plan.localUpdates,
        [SYNC_META_KEY]: plan.meta,
      });
    } finally {
      options.onAfterApplyRemote?.();
    }

    const pushOutcome = await pushDomainEntriesParallel({
      client,
      userId: session.user.id,
      entries: plan.domainsToPush,
    });

    if (pushOutcome.pushedDomains.length > 0) {
      for (const d of pushOutcome.pushedDomains) {
        const hash = pushOutcome.pushedHashes[d];
        if (hash) {
          plan.meta.lastSyncedHashes[d] = hash;
        }
      }
      if (pushOutcome.pushedMaxSyncTs > plan.meta.lastRemoteMaxSyncTs) {
        plan.meta.lastRemoteMaxSyncTs = pushOutcome.pushedMaxSyncTs;
      }
      await chrome.storage.local.set({ [SYNC_META_KEY]: plan.meta });
    }

    if (pushOutcome.error) {
      return {
        ok: false,
        offline: pushOutcome.offline,
        unauthorized: pushOutcome.unauthorized,
        error: pushOutcome.error,
        pulledDomains: plan.pulledDomains,
        pushedDomains: pushOutcome.pushedDomains,
        strategy: 'account_switch',
      };
    }

    return {
      ok: true,
      offline: false,
      unauthorized: false,
      error: null,
      pulledDomains: plan.pulledDomains,
      pushedDomains: pushOutcome.pushedDomains,
      strategy: 'account_switch',
    };
  }

  const localUpdatesToWrite: Record<string, unknown> = {};
  const domainsToPush: DomainPushEntry[] = [];
  const pulledDomains: SyncDomain[] = [];

  // 3. Fusionner uniquement les domaines pertinents :
  // - Pull complet : les 5 domaines
  // - Pull delta : uniquement les domaines renvoyés par le serveur + les domaines dirty locaux
  const domainsToProcess: SyncDomain[] = needsFullPull
    ? ALL_SYNC_DOMAINS
    : ALL_SYNC_DOMAINS.filter(
        (d) => remoteByDomain.has(d) || effectiveDirty.has(d)
      );

  for (const domain of domainsToProcess) {
    const remoteDoc = remoteByDomain.get(domain);

    if (!needsFullPull && !remoteDoc) {
      // En mode delta, l'absence du domaine dans la réponse signifie qu'il n'a pas changé à distance.
      // S'il est dirty en local, on prépare un push direct uniquement si son hash a réellement changé.
      if (effectiveDirty.has(domain)) {
        const entry = buildLocalDomainPushEntry({
          domain,
          localRaw,
          meta,
          userId: session.user.id,
          clientId,
          now,
        });
        if (entry) {
          domainsToPush.push(entry);
        } else {
          effectiveDirty.delete(domain);
        }
      }
      continue;
    }

    const merged = mergeSingleDomain({
      domain,
      localRaw,
      meta,
      remoteDoc,
      userId: session.user.id,
      clientId,
      now,
    });

    Object.assign(localUpdatesToWrite, merged.localUpdates);
    if (merged.localChanged) {
      pulledDomains.push(domain);
    }
    if (merged.pushEntry) {
      domainsToPush.push(merged.pushEntry);
    } else {
      meta.lastSyncedHashes[domain] = merged.hash;
      effectiveDirty.delete(domain);
    }
  }

  meta.lastPullAt = now;
  if (needsFullPull) {
    meta.lastFullPullAt = now;
    meta.supportsDeltaSyncTs =
      remoteByDomain.size === 0 || allReturnedHaveSyncTs;
  }
  meta.lastRemoteMaxSyncTs = observedMaxSyncTs;

  // 4. Appliquer les données fusionnées en local (sans déclencher de boucle push)
  if (Object.keys(localUpdatesToWrite).length > 0) {
    options.onBeforeApplyRemote?.();
    try {
      await chrome.storage.local.set({
        ...localUpdatesToWrite,
        [SYNC_META_KEY]: meta,
      });
    } finally {
      options.onAfterApplyRemote?.();
    }
  } else {
    await chrome.storage.local.set({ [SYNC_META_KEY]: meta });
  }

  // 5. Pousser en parallèle uniquement les domaines modifiés / divergents vers Zenbase
  const pushOutcome = await pushDomainEntriesParallel({
    client,
    userId: session.user.id,
    entries: domainsToPush,
  });

  for (const d of pushOutcome.pushedDomains) {
    const hash = pushOutcome.pushedHashes[d];
    if (hash) {
      meta.lastSyncedHashes[d] = hash;
    }
    effectiveDirty.delete(d);
  }
  if (pushOutcome.pushedMaxSyncTs > meta.lastRemoteMaxSyncTs) {
    meta.lastRemoteMaxSyncTs = pushOutcome.pushedMaxSyncTs;
  }
  meta.pendingDirtyDomains = Array.from(effectiveDirty);
  await chrome.storage.local.set({ [SYNC_META_KEY]: meta });

  if (pushOutcome.error) {
    return {
      ok: false,
      offline: pushOutcome.offline,
      unauthorized: pushOutcome.unauthorized,
      error: pushOutcome.error,
      pulledDomains,
      pushedDomains: pushOutcome.pushedDomains,
      strategy: needsFullPull ? 'full' : 'delta',
    };
  }

  return {
    ok: true,
    offline: false,
    unauthorized: false,
    error: null,
    pulledDomains,
    pushedDomains: pushOutcome.pushedDomains,
    strategy: needsFullPull ? 'full' : 'delta',
  };
}

export async function readSyncSettings(): Promise<ZenbaseSyncSettings> {
  const res = await chrome.storage.local.get([SYNC_SETTINGS_KEY]);
  const raw = res[SYNC_SETTINGS_KEY] as Partial<ZenbaseSyncSettings> | undefined;
  return {
    ...DEFAULT_ZENBASE_SYNC_SETTINGS,
    ...(raw || {}),
  };
}

export async function writeSyncState(
  patch: Partial<ZenbaseSyncState>
): Promise<ZenbaseSyncState> {
  const res = await chrome.storage.local.get([SYNC_STATE_KEY]);
  const current = {
    ...DEFAULT_ZENBASE_SYNC_STATE,
    ...((res[SYNC_STATE_KEY] as Partial<ZenbaseSyncState>) || {}),
  };
  const next: ZenbaseSyncState = { ...current, ...patch };
  await chrome.storage.local.set({ [SYNC_STATE_KEY]: next });
  return next;
}
