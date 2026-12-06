import type { Zenbase } from '@hacp0012/zenbase-sdk';
import {
  DEFAULT_KANBANS,
  DEFAULT_KANBAN_TEMPLATES,
  DEFAULT_NOTES,
  DEFAULT_THEME_SETTINGS,
  DEFAULT_TIMERS,
  DEFAULT_TIMER_SOUND_ID,
  DEFAULT_TODO_LISTS,
  DEFAULT_ZENBASE_CONFIG,
  DEFAULT_ZENBASE_SYNC_SETTINGS,
  DEFAULT_ZENBASE_SYNC_STATE,
  KanbanBoard,
  KanbanCard,
  KanbanColumn,
  KanbanTemplate,
  NoteItem,
  StoredAuthSession,
  SyncCollectionName,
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
import {
  ALL_SYNC_COLLECTIONS,
  AnyRemoteSyncDoc,
  GranularSyncOutcome,
  LocalEntitySnapshot,
  RemoteKanbanBoardDoc,
  RemoteKanbanCardDoc,
  RemoteKanbanColumnMeta,
  RemoteKanbanTemplateDoc,
  RemoteNoteDoc,
  RemotePreferencesDoc,
  RemoteTimerDoc,
  RemoteTodoListDoc,
  RemoteTodoTaskDoc,
  SYNCED_STORAGE_KEYS,
  SYNC_META_SCHEMA_VERSION,
  SyncItemVersion,
  SyncMetaStoreV2,
  SyncOutboxEntry,
  SyncedStorageKey,
  collectionToDomain,
  entityKey,
  makeRemoteDocId,
} from './zenbaseSyncTypes';

export {
  ALL_SYNC_COLLECTIONS,
  SYNCED_STORAGE_KEYS,
  SYNC_META_SCHEMA_VERSION,
  collectionToDomain,
  entityKey,
  makeRemoteDocId,
};
export type {
  AnyRemoteSyncDoc,
  GranularSyncOutcome,
  LocalEntitySnapshot,
  RemoteKanbanBoardDoc,
  RemoteKanbanCardDoc,
  RemoteKanbanTemplateDoc,
  RemoteNoteDoc,
  RemotePreferencesDoc,
  RemoteTimerDoc,
  RemoteTodoListDoc,
  RemoteTodoTaskDoc,
  SyncItemVersion,
  SyncMetaStoreV2,
  SyncOutboxEntry,
  SyncedStorageKey,
};

export const SYNC_STATE_KEY = 'zenbaseSyncState';
export const SYNC_SETTINGS_KEY = 'zenbaseSyncSettings';
export const SYNC_META_KEY = 'zenbaseSyncMeta';
export const SYNC_CLIENT_ID_KEY = 'zenbaseSyncClientId';

const SOFT_DELETE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 jours avant purge définitive
const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000; // Purge au plus 1 fois par 24 h
const DELTA_PULL_SKEW_MS = 5_000; // Marge anti-dérive d'horloge pour requêtes delta
const COLLECTION_PAGE_SIZE = 500;
const OUTBOX_CONCURRENCY = 3;

export interface StorageAdapter {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

const defaultStorageAdapter: StorageAdapter = {
  get: (keys) => chrome.storage.local.get(keys),
  set: (items) => chrome.storage.local.set(items),
};

let cachedSyncClientId: string | null = null;

export async function getOrCreateSyncClientId(
  storage: StorageAdapter = defaultStorageAdapter
): Promise<string> {
  if (cachedSyncClientId) return cachedSyncClientId;
  try {
    const res = await storage.get([SYNC_CLIENT_ID_KEY]);
    if (
      typeof res[SYNC_CLIENT_ID_KEY] === 'string' &&
      res[SYNC_CLIENT_ID_KEY]
    ) {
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
    await storage.set({ [SYNC_CLIENT_ID_KEY]: generated });
  } catch {
    // ignore
  }
  return generated;
}

export function resetCachedSyncClientIdForTests(): void {
  cachedSyncClientId = null;
}

// ============================================================================
// Métadonnées v2 & Utilitaires
// ============================================================================

function createEmptyCursors(): Record<SyncCollectionName, number> {
  return {
    notes: 0,
    todo_lists: 0,
    todo_tasks: 0,
    kanban_boards: 0,
    kanban_cards: 0,
    kanban_templates: 0,
    timers: 0,
    user_preferences: 0,
  };
}

export function createEmptySyncMeta(
  userId: string | null = null
): SyncMetaStoreV2 {
  return {
    schemaVersion: SYNC_META_SCHEMA_VERSION,
    userId,
    cursors: createEmptyCursors(),
    itemVersions: {},
    outbox: {},
    lastFullPullAt: 0,
    lastPullAt: 0,
    lastPurgeAt: 0,
  };
}

export function normalizeSyncMeta(
  raw: unknown,
  fallbackUserId: string | null = null
): SyncMetaStoreV2 {
  if (!raw || typeof raw !== 'object') {
    return createEmptySyncMeta(fallbackUserId);
  }
  const obj = raw as Partial<SyncMetaStoreV2>;
  // Réinitialisation propre si d'anciennes métadonnées v1 (user_sync_data) sont présentes
  if (obj.schemaVersion !== SYNC_META_SCHEMA_VERSION) {
    return createEmptySyncMeta(fallbackUserId);
  }

  const base = createEmptySyncMeta(
    typeof obj.userId === 'string' ? obj.userId : fallbackUserId
  );

  if (obj.cursors && typeof obj.cursors === 'object') {
    for (const col of ALL_SYNC_COLLECTIONS) {
      const val = obj.cursors[col];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        base.cursors[col] = val;
      }
    }
  }

  if (obj.itemVersions && typeof obj.itemVersions === 'object') {
    for (const [k, v] of Object.entries(obj.itemVersions)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof v.updatedAt === 'number' &&
        typeof v.hash === 'string'
      ) {
        base.itemVersions[k] = {
          updatedAt: v.updatedAt,
          deletedAt: typeof v.deletedAt === 'number' ? v.deletedAt : null,
          hash: v.hash,
        };
      }
    }
  }

  if (obj.outbox && typeof obj.outbox === 'object') {
    for (const [k, entry] of Object.entries(obj.outbox)) {
      if (
        entry &&
        typeof entry === 'object' &&
        ALL_SYNC_COLLECTIONS.includes(entry.collection) &&
        typeof entry.itemId === 'string' &&
        typeof entry.docId === 'string' &&
        (entry.op === 'upsert' || entry.op === 'soft_delete') &&
        entry.record &&
        typeof entry.record === 'object'
      ) {
        base.outbox[k] = entry;
      }
    }
  }

  if (typeof obj.lastFullPullAt === 'number' && Number.isFinite(obj.lastFullPullAt)) {
    base.lastFullPullAt = obj.lastFullPullAt;
  }
  if (typeof obj.lastPullAt === 'number' && Number.isFinite(obj.lastPullAt)) {
    base.lastPullAt = obj.lastPullAt;
  }
  if (typeof obj.lastPurgeAt === 'number' && Number.isFinite(obj.lastPurgeAt)) {
    base.lastPurgeAt = obj.lastPurgeAt;
  }

  return base;
}

export function getOutboxStats(meta: SyncMetaStoreV2): {
  count: number;
  domains: SyncDomain[];
} {
  const entries = Object.values(meta.outbox);
  const domainsSet = new Set<SyncDomain>();
  for (const entry of entries) {
    domainsSet.add(collectionToDomain(entry.collection));
  }
  return {
    count: entries.length,
    domains: Array.from(domainsSet),
  };
}

export function stableStringify(value: unknown): string {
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
      ringing: false,
    }));
}

/**
 * Calcule un hash canonique indépendant des métadonnées de transport (`sync_ts`, `client_id`, `item_updated_at`)
 * afin de détecter uniquement les vrais changements métier.
 */
export function computeCanonicalEntityHash(
  collection: SyncCollectionName,
  doc: AnyRemoteSyncDoc
): string {
  const isDeleted = doc.deleted_at !== null;
  if (isDeleted) {
    return `${collection}:deleted:${doc.item_id}`;
  }

  switch (collection) {
    case 'notes': {
      const d = doc as RemoteNoteDoc;
      return stableStringify({
        item_id: d.item_id,
        title: d.title,
        content: d.content,
        pinned: Boolean(d.pinned),
        color: d.color,
        font_size: d.font_size ?? null,
        editor_settings: d.editor_settings ?? null,
        ignored_spell_words: d.ignored_spell_words ?? null,
      });
    }
    case 'todo_lists': {
      const d = doc as RemoteTodoListDoc;
      return stableStringify({
        item_id: d.item_id,
        title: d.title,
        position: d.position,
      });
    }
    case 'todo_tasks': {
      const d = doc as RemoteTodoTaskDoc;
      return stableStringify({
        item_id: d.item_id,
        list_id: d.list_id,
        position: d.position,
        text: d.text,
        description: d.description || '',
        duration_minutes: d.duration_minutes ?? null,
        status: d.status,
        completed: Boolean(d.completed),
        priority: d.priority,
        created_at_ms: d.created_at_ms,
        collapsed: Boolean(d.collapsed),
        children: d.children ?? [],
      });
    }
    case 'kanban_boards': {
      const d = doc as RemoteKanbanBoardDoc;
      return stableStringify({
        item_id: d.item_id,
        title: d.title,
        created_at_ms: d.created_at_ms ?? null,
        position: d.position,
        columns: d.columns.map((c) => ({ id: c.id, title: c.title })),
      });
    }
    case 'kanban_cards': {
      const d = doc as RemoteKanbanCardDoc;
      return stableStringify({
        item_id: d.item_id,
        board_id: d.board_id,
        column_id: d.column_id,
        position: d.position,
        title: d.title,
        description: d.description || '',
        tag: d.tag || '',
        color: d.color,
        duration_minutes: d.duration_minutes ?? null,
      });
    }
    case 'kanban_templates': {
      const d = doc as RemoteKanbanTemplateDoc;
      return stableStringify({
        item_id: d.item_id,
        name: d.name,
        columns: d.columns,
        is_default: Boolean(d.is_default),
        position: d.position,
      });
    }
    case 'timers': {
      const d = doc as RemoteTimerDoc;
      return stableStringify({
        item_id: d.item_id,
        label: d.label,
        duration_seconds: d.duration_seconds,
        remaining_seconds: d.remaining_seconds,
        status: d.status,
        end_time: d.end_time ?? null,
        sound_id: d.sound_id,
        repeat_alarm: Boolean(d.repeat_alarm),
        position: d.position,
      });
    }
    case 'user_preferences': {
      const d = doc as RemotePreferencesDoc;
      return stableStringify({
        theme_settings: d.theme_settings,
        is_tab_bar_pinned: Boolean(d.is_tab_bar_pinned),
      });
    }
  }
}

// ============================================================================
// Conversion Local <-> Documents Zenbase
// ============================================================================

function noteToRemoteDoc(
  note: NoteItem,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteNoteDoc {
  const updatedAt = Math.max(now, note.updatedAt || 0);
  return {
    user_id: userId,
    item_id: note.id,
    title: note.title,
    content: note.content,
    pinned: Boolean(note.pinned),
    color: note.color || 'default',
    note_updated_at: note.updatedAt || updatedAt,
    ...(note.fontSize !== undefined ? { font_size: note.fontSize } : {}),
    ...(note.editorSettings !== undefined
      ? { editor_settings: note.editorSettings }
      : {}),
    ...(note.ignoredSpellWords !== undefined
      ? { ignored_spell_words: note.ignoredSpellWords }
      : {}),
    item_updated_at: updatedAt,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function remoteDocToNote(doc: RemoteNoteDoc): NoteItem {
  return {
    id: doc.item_id,
    title: doc.title,
    content: doc.content,
    pinned: Boolean(doc.pinned),
    color: doc.color || 'default',
    updatedAt: doc.note_updated_at || doc.item_updated_at || Date.now(),
    ...(doc.font_size !== undefined ? { fontSize: doc.font_size } : {}),
    ...(doc.editor_settings !== undefined
      ? { editorSettings: doc.editor_settings }
      : {}),
    ...(doc.ignored_spell_words !== undefined
      ? { ignoredSpellWords: doc.ignored_spell_words }
      : {}),
  };
}

function todoListToRemoteDoc(
  list: TodoList,
  position: number,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteTodoListDoc {
  return {
    user_id: userId,
    item_id: list.id,
    title: list.title,
    position,
    item_updated_at: now,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function todoTaskToRemoteDoc(
  task: TodoTask,
  listId: string,
  position: number,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteTodoTaskDoc {
  const status = task.status || (task.completed ? 'completed' : 'not_started');
  return {
    user_id: userId,
    item_id: task.id,
    list_id: listId,
    position,
    text: task.text,
    description: task.description || '',
    ...(task.durationMinutes !== undefined
      ? { duration_minutes: task.durationMinutes }
      : {}),
    status,
    completed: status === 'completed',
    priority: task.priority || 'medium',
    created_at_ms: task.createdAt || now,
    ...(task.collapsed !== undefined ? { collapsed: task.collapsed } : {}),
    ...(task.children && task.children.length > 0
      ? { children: task.children }
      : {}),
    item_updated_at: now,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function remoteDocToTodoTask(doc: RemoteTodoTaskDoc): TodoTask {
  return {
    id: doc.item_id,
    text: doc.text,
    description: doc.description || '',
    ...(doc.duration_minutes !== undefined
      ? { durationMinutes: doc.duration_minutes }
      : {}),
    status: doc.status || (doc.completed ? 'completed' : 'not_started'),
    completed: doc.status === 'completed' || Boolean(doc.completed),
    priority: doc.priority || 'medium',
    createdAt: doc.created_at_ms || doc.item_updated_at || Date.now(),
    ...(doc.collapsed !== undefined ? { collapsed: doc.collapsed } : {}),
    ...(doc.children && doc.children.length > 0
      ? { children: doc.children }
      : {}),
  };
}

function kanbanBoardToRemoteDoc(
  board: KanbanBoard,
  position: number,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteKanbanBoardDoc {
  const columns: RemoteKanbanColumnMeta[] = (board.columns || []).map((c) => ({
    id: c.id,
    title: c.title,
  }));
  return {
    user_id: userId,
    item_id: board.id,
    title: board.title,
    ...(board.createdAt !== undefined ? { created_at_ms: board.createdAt } : {}),
    position,
    columns,
    item_updated_at: now,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function kanbanCardToRemoteDoc(
  card: KanbanCard,
  boardId: string,
  columnId: string,
  position: number,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteKanbanCardDoc {
  return {
    user_id: userId,
    item_id: card.id,
    board_id: boardId,
    column_id: columnId,
    position,
    title: card.title,
    description: card.description || '',
    tag: card.tag || '',
    color: card.color || 'amber',
    ...(card.durationMinutes !== undefined
      ? { duration_minutes: card.durationMinutes }
      : {}),
    item_updated_at: now,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function remoteDocToKanbanCard(doc: RemoteKanbanCardDoc): KanbanCard {
  return {
    id: doc.item_id,
    title: doc.title,
    description: doc.description || '',
    tag: doc.tag || '',
    color: doc.color || 'amber',
    ...(doc.duration_minutes !== undefined
      ? { durationMinutes: doc.duration_minutes }
      : {}),
  };
}

function kanbanTemplateToRemoteDoc(
  tpl: KanbanTemplate,
  position: number,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteKanbanTemplateDoc {
  return {
    user_id: userId,
    item_id: tpl.id,
    name: tpl.name,
    columns: Array.isArray(tpl.columns) ? tpl.columns : [],
    is_default: Boolean(tpl.isDefault),
    position,
    item_updated_at: now,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function remoteDocToKanbanTemplate(doc: RemoteKanbanTemplateDoc): KanbanTemplate {
  return {
    id: doc.item_id,
    name: doc.name,
    columns: Array.isArray(doc.columns) ? doc.columns : [],
    isDefault: Boolean(doc.is_default),
  };
}

function timerToRemoteDoc(
  timer: TimerItem,
  position: number,
  userId: string,
  clientId: string,
  now: number,
  deletedAt: number | null = null
): RemoteTimerDoc {
  return {
    user_id: userId,
    item_id: timer.id,
    label: timer.label,
    duration_seconds: timer.durationSeconds,
    remaining_seconds: timer.remainingSeconds,
    status: timer.status,
    end_time: timer.endTime ?? null,
    sound_id: timer.soundId || DEFAULT_TIMER_SOUND_ID,
    repeat_alarm: Boolean(timer.repeatAlarm),
    position,
    item_updated_at: now,
    deleted_at: deletedAt,
    sync_ts: now,
    client_id: clientId,
  };
}

function remoteDocToTimer(
  doc: RemoteTimerDoc,
  localRinging = false
): TimerItem {
  return {
    id: doc.item_id,
    label: doc.label,
    durationSeconds: doc.duration_seconds,
    remainingSeconds: doc.remaining_seconds,
    status: doc.status,
    endTime: doc.end_time ?? null,
    soundId: doc.sound_id || DEFAULT_TIMER_SOUND_ID,
    repeatAlarm: Boolean(doc.repeat_alarm),
    ringing: localRinging,
  };
}

function preferencesToRemoteDoc(
  themeSettings: ThemeSettings,
  isTabBarPinned: boolean,
  themeUpdatedAt: number,
  tabBarUpdatedAt: number,
  userId: string,
  clientId: string,
  now: number
): RemotePreferencesDoc {
  return {
    user_id: userId,
    item_id: 'preferences',
    theme_settings: themeSettings,
    theme_updated_at: themeUpdatedAt,
    is_tab_bar_pinned: isTabBarPinned,
    tab_bar_updated_at: tabBarUpdatedAt,
    item_updated_at: Math.max(themeUpdatedAt, tabBarUpdatedAt, now),
    deleted_at: null,
    sync_ts: now,
    client_id: clientId,
  };
}

export function extractLocalEntities(
  localRaw: Record<string, unknown>,
  userId: string,
  clientId: string,
  now: number,
  meta?: SyncMetaStoreV2
): LocalEntitySnapshot {
  const snapshot: LocalEntitySnapshot = {
    notes: new Map(),
    todo_lists: new Map(),
    todo_tasks: new Map(),
    kanban_boards: new Map(),
    kanban_cards: new Map(),
    kanban_templates: new Map(),
    timers: new Map(),
    user_preferences: new Map(),
  };

  const localNotes: NoteItem[] = Array.isArray(localRaw.notes)
    ? (localRaw.notes as NoteItem[])
    : DEFAULT_NOTES;
  for (const note of localNotes) {
    if (!note?.id) continue;
    const prevTs = meta?.itemVersions[entityKey('notes', note.id)]?.updatedAt || 0;
    const doc = noteToRemoteDoc(note, userId, clientId, now);
    doc.item_updated_at = Math.max(prevTs, note.updatedAt || 0);
    snapshot.notes.set(note.id, doc);
  }

  const localLists: TodoList[] = Array.isArray(localRaw.todoLists)
    ? (localRaw.todoLists as TodoList[])
    : DEFAULT_TODO_LISTS;
  localLists.forEach((list, listIdx) => {
    if (!list?.id) return;
    const listTs =
      meta?.itemVersions[entityKey('todo_lists', list.id)]?.updatedAt || 0;
    const listDoc = todoListToRemoteDoc(list, listIdx, userId, clientId, now);
    listDoc.item_updated_at = listTs;
    snapshot.todo_lists.set(list.id, listDoc);

    (list.tasks || []).forEach((task, taskIdx) => {
      if (!task?.id) return;
      const taskTs =
        meta?.itemVersions[entityKey('todo_tasks', task.id)]?.updatedAt || 0;
      const taskDoc = todoTaskToRemoteDoc(
        task,
        list.id,
        taskIdx,
        userId,
        clientId,
        now
      );
      taskDoc.item_updated_at = Math.max(taskTs, task.createdAt || 0);
      snapshot.todo_tasks.set(task.id, taskDoc);
    });
  });

  const rawKanbans: KanbanBoard[] = Array.isArray(localRaw.kanbans)
    ? (localRaw.kanbans as KanbanBoard[])
    : DEFAULT_KANBANS;
  const syncableBoards = filterSyncableKanbans(rawKanbans);
  syncableBoards.forEach((board, boardIdx) => {
    if (!board?.id) return;
    const boardTs =
      meta?.itemVersions[entityKey('kanban_boards', board.id)]?.updatedAt || 0;
    const boardDoc = kanbanBoardToRemoteDoc(
      board,
      boardIdx,
      userId,
      clientId,
      now
    );
    boardDoc.item_updated_at = Math.max(boardTs, board.createdAt || 0);
    snapshot.kanban_boards.set(board.id, boardDoc);

    (board.columns || []).forEach((col) => {
      (col.cards || []).forEach((card, cardIdx) => {
        if (!card?.id) return;
        const cardTs =
          meta?.itemVersions[entityKey('kanban_cards', card.id)]?.updatedAt || 0;
        const cardDoc = kanbanCardToRemoteDoc(
          card,
          board.id,
          col.id,
          cardIdx,
          userId,
          clientId,
          now
        );
        cardDoc.item_updated_at = cardTs;
        snapshot.kanban_cards.set(card.id, cardDoc);
      });
    });
  });

  const localTemplates: KanbanTemplate[] = Array.isArray(
    localRaw.kanbanTemplates
  )
    ? (localRaw.kanbanTemplates as KanbanTemplate[])
    : DEFAULT_KANBAN_TEMPLATES;
  localTemplates.forEach((tpl, idx) => {
    if (!tpl?.id) return;
    const tplTs =
      meta?.itemVersions[entityKey('kanban_templates', tpl.id)]?.updatedAt || 0;
    const tplDoc = kanbanTemplateToRemoteDoc(tpl, idx, userId, clientId, now);
    tplDoc.item_updated_at = tplTs;
    snapshot.kanban_templates.set(tpl.id, tplDoc);
  });

  const rawTimers: TimerItem[] = Array.isArray(localRaw.timers)
    ? (localRaw.timers as TimerItem[])
    : DEFAULT_TIMERS;
  const savedTimers = filterSyncableTimers(rawTimers);
  savedTimers.forEach((timer, idx) => {
    if (!timer?.id) return;
    const timerTs =
      meta?.itemVersions[entityKey('timers', timer.id)]?.updatedAt || 0;
    const timerDoc = timerToRemoteDoc(timer, idx, userId, clientId, now);
    timerDoc.item_updated_at = timerTs;
    snapshot.timers.set(timer.id, timerDoc);
  });

  const themeSettings: ThemeSettings =
    (localRaw.themeSettings as ThemeSettings) || DEFAULT_THEME_SETTINGS;
  const isTabBarPinned =
    typeof localRaw.isTabBarPinned === 'boolean'
      ? (localRaw.isTabBarPinned as boolean)
      : true;
  const prefOutbox = meta?.outbox[entityKey('user_preferences', 'preferences')]
    ?.record as RemotePreferencesDoc | undefined;
  const prefVerTs =
    meta?.itemVersions[entityKey('user_preferences', 'preferences')]
      ?.updatedAt || 0;
  const themeUpdatedAt = prefOutbox?.theme_updated_at ?? prefVerTs;
  const tabBarUpdatedAt = prefOutbox?.tab_bar_updated_at ?? prefVerTs;
  const prefDoc = preferencesToRemoteDoc(
    themeSettings,
    isTabBarPinned,
    themeUpdatedAt,
    tabBarUpdatedAt,
    userId,
    clientId,
    now
  );
  prefDoc.item_updated_at = Math.max(themeUpdatedAt, tabBarUpdatedAt);
  snapshot.user_preferences.set('preferences', prefDoc);

  return snapshot;
}

export function materializeLocalState(
  snapshot: LocalEntitySnapshot,
  currentLocalRaw: Record<string, unknown>
): Record<SyncedStorageKey, unknown> {
  // 1. Notes (épinglées d'abord, puis plus récentes)
  const notes = Array.from(snapshot.notes.values())
    .filter((d) => d.deleted_at === null)
    .map(remoteDocToNote)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

  // 2. TodoLists + TodoTasks
  const sortedLists = Array.from(snapshot.todo_lists.values())
    .filter((d) => d.deleted_at === null)
    .sort((a, b) => a.position - b.position || a.item_id.localeCompare(b.item_id));
  const tasksByList = new Map<string, RemoteTodoTaskDoc[]>();
  for (const taskDoc of snapshot.todo_tasks.values()) {
    if (taskDoc.deleted_at !== null) continue;
    const bucket = tasksByList.get(taskDoc.list_id) || [];
    bucket.push(taskDoc);
    tasksByList.set(taskDoc.list_id, bucket);
  }
  const todoLists: TodoList[] = sortedLists.map((listDoc) => {
    const listTasks = (tasksByList.get(listDoc.item_id) || [])
      .sort(
        (a, b) =>
          a.position - b.position ||
          a.created_at_ms - b.created_at_ms ||
          a.item_id.localeCompare(b.item_id)
      )
      .map(remoteDocToTodoTask);
    return {
      id: listDoc.item_id,
      title: listDoc.title,
      tasks: listTasks,
    };
  });

  // 3. Kanbans (préserve le tableau système `kb_todos_sync` s'il existait localement)
  const rawExistingKanbans = Array.isArray(currentLocalRaw.kanbans)
    ? (currentLocalRaw.kanbans as KanbanBoard[])
    : [];
  const systemTodosBoard = rawExistingKanbans.find(
    (b) => b && (b.id === TODOS_KANBAN_BOARD_ID || b.isSystemTodosBoard)
  );

  const cardsByBoardCol = new Map<string, RemoteKanbanCardDoc[]>();
  for (const cardDoc of snapshot.kanban_cards.values()) {
    if (cardDoc.deleted_at !== null) continue;
    const key = `${cardDoc.board_id}::${cardDoc.column_id}`;
    const bucket = cardsByBoardCol.get(key) || [];
    bucket.push(cardDoc);
    cardsByBoardCol.set(key, bucket);
  }

  const customBoards: KanbanBoard[] = Array.from(snapshot.kanban_boards.values())
    .filter((b) => b.deleted_at === null && b.item_id !== TODOS_KANBAN_BOARD_ID)
    .sort((a, b) => a.position - b.position || a.item_id.localeCompare(b.item_id))
    .map((boardDoc) => {
      const columns: KanbanColumn[] = (boardDoc.columns || []).map((colMeta) => {
        const colCards = (
          cardsByBoardCol.get(`${boardDoc.item_id}::${colMeta.id}`) || []
        )
          .sort(
            (a, b) =>
              a.position - b.position || a.item_id.localeCompare(b.item_id)
          )
          .map(remoteDocToKanbanCard);
        return {
          id: colMeta.id,
          title: colMeta.title,
          cards: colCards,
        };
      });
      return {
        id: boardDoc.item_id,
        title: boardDoc.title,
        ...(boardDoc.created_at_ms !== undefined
          ? { createdAt: boardDoc.created_at_ms }
          : {}),
        columns,
      };
    });

  const kanbans: KanbanBoard[] = systemTodosBoard
    ? [systemTodosBoard, ...customBoards]
    : customBoards;

  // 4. Kanban Templates
  const kanbanTemplates: KanbanTemplate[] = Array.from(
    snapshot.kanban_templates.values()
  )
    .filter((t) => t.deleted_at === null)
    .sort((a, b) => a.position - b.position || a.item_id.localeCompare(b.item_id))
    .map(remoteDocToKanbanTemplate);

  // 5. Timers (préserve les timers temporaires et l'état de sonnerie local)
  const rawExistingTimers = Array.isArray(currentLocalRaw.timers)
    ? (currentLocalRaw.timers as TimerItem[])
    : [];
  const localTempTimers = rawExistingTimers.filter((t) => t && t.isTemporary);
  const localRingingIds = new Set(
    rawExistingTimers.filter((t) => t && t.ringing).map((t) => t.id)
  );
  const savedTimers = Array.from(snapshot.timers.values())
    .filter((t) => t.deleted_at === null)
    .sort((a, b) => a.position - b.position || a.item_id.localeCompare(b.item_id))
    .map((t) => remoteDocToTimer(t, localRingingIds.has(t.item_id)));
  const timers: TimerItem[] = [...savedTimers, ...localTempTimers];

  // 6. Préférences
  const prefDoc = snapshot.user_preferences.get('preferences');
  const themeSettings: ThemeSettings =
    prefDoc?.theme_settings ??
    (currentLocalRaw.themeSettings as ThemeSettings) ??
    DEFAULT_THEME_SETTINGS;
  const isTabBarPinned: boolean =
    typeof prefDoc?.is_tab_bar_pinned === 'boolean'
      ? prefDoc.is_tab_bar_pinned
      : typeof currentLocalRaw.isTabBarPinned === 'boolean'
      ? (currentLocalRaw.isTabBarPinned as boolean)
      : true;

  return {
    notes,
    todoLists,
    kanbans,
    kanbanTemplates,
    timers,
    themeSettings,
    isTabBarPinned,
  };
}

// ============================================================================
// Parsing des documents distants Zenbase
// ============================================================================

export function parseRemoteEntityDoc(
  collection: SyncCollectionName,
  raw: unknown
): AnyRemoteSyncDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const data =
    rec.data && typeof rec.data === 'object'
      ? (rec.data as Record<string, unknown>)
      : rec;

  const userId = typeof data.user_id === 'string' ? data.user_id : '';
  const itemId =
    typeof data.item_id === 'string' && data.item_id
      ? data.item_id
      : collection === 'user_preferences'
      ? 'preferences'
      : '';
  if (!userId || !itemId) return null;

  const syncTs =
    typeof data.sync_ts === 'number' && Number.isFinite(data.sync_ts)
      ? data.sync_ts
      : typeof data.item_updated_at === 'number' &&
        Number.isFinite(data.item_updated_at)
      ? data.item_updated_at
      : 0;
  const itemUpdatedAt =
    typeof data.item_updated_at === 'number' &&
    Number.isFinite(data.item_updated_at)
      ? data.item_updated_at
      : syncTs;
  const deletedAt =
    typeof data.deleted_at === 'number' && Number.isFinite(data.deleted_at)
      ? data.deleted_at
      : null;
  const clientId = typeof data.client_id === 'string' ? data.client_id : '';

  const base = {
    user_id: userId,
    item_id: itemId,
    item_updated_at: itemUpdatedAt,
    deleted_at: deletedAt,
    sync_ts: syncTs,
    client_id: clientId,
  };

  switch (collection) {
    case 'notes':
      return {
        ...base,
        title: typeof data.title === 'string' ? data.title : '',
        content: typeof data.content === 'string' ? data.content : '',
        pinned: Boolean(data.pinned),
        color:
          typeof data.color === 'string'
            ? (data.color as RemoteNoteDoc['color'])
            : 'default',
        note_updated_at:
          typeof data.note_updated_at === 'number'
            ? data.note_updated_at
            : itemUpdatedAt,
        ...(typeof data.font_size === 'number'
          ? { font_size: data.font_size }
          : {}),
        ...(data.editor_settings && typeof data.editor_settings === 'object'
          ? {
              editor_settings:
                data.editor_settings as RemoteNoteDoc['editor_settings'],
            }
          : {}),
        ...(Array.isArray(data.ignored_spell_words)
          ? { ignored_spell_words: data.ignored_spell_words as string[] }
          : {}),
      } satisfies RemoteNoteDoc;

    case 'todo_lists':
      return {
        ...base,
        title: typeof data.title === 'string' ? data.title : '',
        position: typeof data.position === 'number' ? data.position : 0,
      } satisfies RemoteTodoListDoc;

    case 'todo_tasks':
      return {
        ...base,
        list_id: typeof data.list_id === 'string' ? data.list_id : '',
        position: typeof data.position === 'number' ? data.position : 0,
        text: typeof data.text === 'string' ? data.text : '',
        description:
          typeof data.description === 'string' ? data.description : '',
        ...(typeof data.duration_minutes === 'number'
          ? { duration_minutes: data.duration_minutes }
          : {}),
        status:
          data.status === 'in_progress' || data.status === 'completed'
            ? data.status
            : 'not_started',
        completed: Boolean(data.completed || data.status === 'completed'),
        priority:
          data.priority === 'high' || data.priority === 'low'
            ? data.priority
            : 'medium',
        created_at_ms:
          typeof data.created_at_ms === 'number'
            ? data.created_at_ms
            : itemUpdatedAt,
        ...(typeof data.collapsed === 'boolean'
          ? { collapsed: data.collapsed }
          : {}),
        ...(Array.isArray(data.children)
          ? { children: data.children as TodoTask[] }
          : {}),
      } satisfies RemoteTodoTaskDoc;

    case 'kanban_boards':
      return {
        ...base,
        title: typeof data.title === 'string' ? data.title : '',
        ...(typeof data.created_at_ms === 'number'
          ? { created_at_ms: data.created_at_ms }
          : {}),
        position: typeof data.position === 'number' ? data.position : 0,
        columns: Array.isArray(data.columns)
          ? (data.columns as RemoteKanbanColumnMeta[]).filter(
              (c) => c && typeof c.id === 'string'
            )
          : [],
      } satisfies RemoteKanbanBoardDoc;

    case 'kanban_cards':
      return {
        ...base,
        board_id: typeof data.board_id === 'string' ? data.board_id : '',
        column_id: typeof data.column_id === 'string' ? data.column_id : '',
        position: typeof data.position === 'number' ? data.position : 0,
        title: typeof data.title === 'string' ? data.title : '',
        description:
          typeof data.description === 'string' ? data.description : '',
        tag: typeof data.tag === 'string' ? data.tag : '',
        color:
          typeof data.color === 'string'
            ? (data.color as RemoteKanbanCardDoc['color'])
            : 'amber',
        ...(typeof data.duration_minutes === 'number'
          ? { duration_minutes: data.duration_minutes }
          : {}),
      } satisfies RemoteKanbanCardDoc;

    case 'kanban_templates':
      return {
        ...base,
        name: typeof data.name === 'string' ? data.name : '',
        columns: Array.isArray(data.columns)
          ? (data.columns as string[])
          : [],
        is_default: Boolean(data.is_default),
        position: typeof data.position === 'number' ? data.position : 0,
      } satisfies RemoteKanbanTemplateDoc;

    case 'timers':
      return {
        ...base,
        label: typeof data.label === 'string' ? data.label : '',
        duration_seconds:
          typeof data.duration_seconds === 'number'
            ? data.duration_seconds
            : 0,
        remaining_seconds:
          typeof data.remaining_seconds === 'number'
            ? data.remaining_seconds
            : 0,
        status:
          data.status === 'running' ||
          data.status === 'paused' ||
          data.status === 'finished'
            ? data.status
            : 'idle',
        end_time: typeof data.end_time === 'number' ? data.end_time : null,
        sound_id:
          typeof data.sound_id === 'string'
            ? (data.sound_id as RemoteTimerDoc['sound_id'])
            : DEFAULT_TIMER_SOUND_ID,
        repeat_alarm: Boolean(data.repeat_alarm),
        position: typeof data.position === 'number' ? data.position : 0,
      } satisfies RemoteTimerDoc;

    case 'user_preferences':
      return {
        ...base,
        item_id: 'preferences',
        theme_settings:
          data.theme_settings && typeof data.theme_settings === 'object'
            ? (data.theme_settings as ThemeSettings)
            : DEFAULT_THEME_SETTINGS,
        theme_updated_at:
          typeof data.theme_updated_at === 'number'
            ? data.theme_updated_at
            : itemUpdatedAt,
        is_tab_bar_pinned:
          typeof data.is_tab_bar_pinned === 'boolean'
            ? data.is_tab_bar_pinned
            : true,
        tab_bar_updated_at:
          typeof data.tab_bar_updated_at === 'number'
            ? data.tab_bar_updated_at
            : itemUpdatedAt,
      } satisfies RemotePreferencesDoc;
  }
}

// ============================================================================
// Diff granulaire local (chrome.storage.onChanged -> Outbox par entité)
// ============================================================================

export interface LocalDiffOutcome {
  changed: boolean;
  mutatedCollections: SyncCollectionName[];
  hasNoteMutation: boolean;
  hasDiscreteMutation: boolean;
}

function enqueueMutation(params: {
  meta: SyncMetaStoreV2;
  collection: SyncCollectionName;
  itemId: string;
  op: 'upsert' | 'soft_delete';
  record: AnyRemoteSyncDoc;
  userId: string;
  now: number;
  enqueueToOutbox: boolean;
}): void {
  const { meta, collection, itemId, op, record, userId, now, enqueueToOutbox } =
    params;
  const key = entityKey(collection, itemId);
  const hash = computeCanonicalEntityHash(collection, record);

  meta.itemVersions[key] = {
    updatedAt: record.item_updated_at,
    deletedAt: record.deleted_at,
    hash,
  };

  if (enqueueToOutbox && userId) {
    meta.outbox[key] = {
      collection,
      itemId,
      docId: makeRemoteDocId(userId, collection, itemId),
      op,
      record,
      enqueuedAt: now,
    };
  }
}

export function diffStorageChangeToOutbox(params: {
  meta: SyncMetaStoreV2;
  key: SyncedStorageKey;
  oldValue: unknown;
  newValue: unknown;
  currentLocalRaw?: Record<string, unknown>;
  userId: string | null;
  clientId: string;
  now?: number;
}): LocalDiffOutcome {
  const {
    meta,
    key,
    oldValue,
    newValue,
    currentLocalRaw = {},
    userId,
    clientId,
  } = params;
  const now = params.now ?? Date.now();
  const effectiveUserId = userId || meta.userId || '';
  const trackDeletions = Boolean(userId || meta.userId);
  const enqueueToOutbox = Boolean(userId);
  const mutated = new Set<SyncCollectionName>();

  const diffMap = <T extends AnyRemoteSyncDoc>(
    collection: SyncCollectionName,
    oldMap: Map<string, T>,
    newMap: Map<string, T>
  ): void => {
    for (const [id, nextDoc] of newMap) {
      const prevDoc = oldMap.get(id);
      const nextHash = computeCanonicalEntityHash(collection, nextDoc);
      const prevHash = prevDoc
        ? computeCanonicalEntityHash(collection, prevDoc)
        : null;
      const storedVer = meta.itemVersions[entityKey(collection, id)];
      if (
        !prevDoc ||
        prevHash !== nextHash ||
        typeof storedVer?.deletedAt === 'number'
      ) {
        if (
          storedVer &&
          storedVer.hash === nextHash &&
          storedVer.deletedAt === null &&
          prevDoc
        ) {
          continue;
        }
        enqueueMutation({
          meta,
          collection,
          itemId: id,
          op: 'upsert',
          record: nextDoc,
          userId: effectiveUserId,
          now,
          enqueueToOutbox,
        });
        mutated.add(collection);
      }
    }

    if (trackDeletions) {
      for (const [id, prevDoc] of oldMap) {
        if (!newMap.has(id)) {
          const deletedDoc: T = {
            ...prevDoc,
            item_updated_at: now,
            deleted_at: now,
            sync_ts: now,
            client_id: clientId,
          };
          enqueueMutation({
            meta,
            collection,
            itemId: id,
            op: 'soft_delete',
            record: deletedDoc,
            userId: effectiveUserId,
            now,
            enqueueToOutbox,
          });
          mutated.add(collection);
        }
      }
    }
  };

  if (key === 'notes') {
    const oldArr = Array.isArray(oldValue) ? (oldValue as NoteItem[]) : [];
    const newArr = Array.isArray(newValue) ? (newValue as NoteItem[]) : [];
    const oldMap = new Map<string, RemoteNoteDoc>();
    const newMap = new Map<string, RemoteNoteDoc>();
    for (const n of oldArr) {
      if (n?.id) oldMap.set(n.id, noteToRemoteDoc(n, effectiveUserId, clientId, now));
    }
    for (const n of newArr) {
      if (n?.id) newMap.set(n.id, noteToRemoteDoc(n, effectiveUserId, clientId, now));
    }
    diffMap('notes', oldMap, newMap);
  } else if (key === 'todoLists') {
    const oldArr = Array.isArray(oldValue) ? (oldValue as TodoList[]) : [];
    const newArr = Array.isArray(newValue) ? (newValue as TodoList[]) : [];

    const oldListsMap = new Map<string, RemoteTodoListDoc>();
    const newListsMap = new Map<string, RemoteTodoListDoc>();
    const oldTasksMap = new Map<string, RemoteTodoTaskDoc>();
    const newTasksMap = new Map<string, RemoteTodoTaskDoc>();

    oldArr.forEach((list, lIdx) => {
      if (!list?.id) return;
      oldListsMap.set(
        list.id,
        todoListToRemoteDoc(list, lIdx, effectiveUserId, clientId, now)
      );
      (list.tasks || []).forEach((task, tIdx) => {
        if (!task?.id) return;
        oldTasksMap.set(
          task.id,
          todoTaskToRemoteDoc(task, list.id, tIdx, effectiveUserId, clientId, now)
        );
      });
    });

    newArr.forEach((list, lIdx) => {
      if (!list?.id) return;
      newListsMap.set(
        list.id,
        todoListToRemoteDoc(list, lIdx, effectiveUserId, clientId, now)
      );
      (list.tasks || []).forEach((task, tIdx) => {
        if (!task?.id) return;
        newTasksMap.set(
          task.id,
          todoTaskToRemoteDoc(task, list.id, tIdx, effectiveUserId, clientId, now)
        );
      });
    });

    // Diff sur les listes + diff sur toutes les tâches (gère automatiquement les déplacements entre listes et la cascade de suppression)
    diffMap('todo_lists', oldListsMap, newListsMap);
    diffMap('todo_tasks', oldTasksMap, newTasksMap);
  } else if (key === 'kanbans') {
    const oldArr = filterSyncableKanbans(
      Array.isArray(oldValue) ? (oldValue as KanbanBoard[]) : []
    );
    const newArr = filterSyncableKanbans(
      Array.isArray(newValue) ? (newValue as KanbanBoard[]) : []
    );

    const oldBoardsMap = new Map<string, RemoteKanbanBoardDoc>();
    const newBoardsMap = new Map<string, RemoteKanbanBoardDoc>();
    const oldCardsMap = new Map<string, RemoteKanbanCardDoc>();
    const newCardsMap = new Map<string, RemoteKanbanCardDoc>();

    oldArr.forEach((board, bIdx) => {
      if (!board?.id) return;
      oldBoardsMap.set(
        board.id,
        kanbanBoardToRemoteDoc(board, bIdx, effectiveUserId, clientId, now)
      );
      (board.columns || []).forEach((col) => {
        (col.cards || []).forEach((card, cIdx) => {
          if (!card?.id) return;
          oldCardsMap.set(
            card.id,
            kanbanCardToRemoteDoc(
              card,
              board.id,
              col.id,
              cIdx,
              effectiveUserId,
              clientId,
              now
            )
          );
        });
      });
    });

    newArr.forEach((board, bIdx) => {
      if (!board?.id) return;
      newBoardsMap.set(
        board.id,
        kanbanBoardToRemoteDoc(board, bIdx, effectiveUserId, clientId, now)
      );
      (board.columns || []).forEach((col) => {
        (col.cards || []).forEach((card, cIdx) => {
          if (!card?.id) return;
          newCardsMap.set(
            card.id,
            kanbanCardToRemoteDoc(
              card,
              board.id,
              col.id,
              cIdx,
              effectiveUserId,
              clientId,
              now
            )
          );
        });
      });
    });

    // Diff séparé : déplacer une carte ne modifie pas `kanban_boards`, supprimer un board ou une colonne cascade ses `kanban_cards`
    diffMap('kanban_boards', oldBoardsMap, newBoardsMap);
    diffMap('kanban_cards', oldCardsMap, newCardsMap);
  } else if (key === 'kanbanTemplates') {
    const oldArr = Array.isArray(oldValue)
      ? (oldValue as KanbanTemplate[])
      : [];
    const newArr = Array.isArray(newValue)
      ? (newValue as KanbanTemplate[])
      : [];
    const oldMap = new Map<string, RemoteKanbanTemplateDoc>();
    const newMap = new Map<string, RemoteKanbanTemplateDoc>();
    oldArr.forEach((tpl, idx) => {
      if (tpl?.id)
        oldMap.set(
          tpl.id,
          kanbanTemplateToRemoteDoc(tpl, idx, effectiveUserId, clientId, now)
        );
    });
    newArr.forEach((tpl, idx) => {
      if (tpl?.id)
        newMap.set(
          tpl.id,
          kanbanTemplateToRemoteDoc(tpl, idx, effectiveUserId, clientId, now)
        );
    });
    diffMap('kanban_templates', oldMap, newMap);
  } else if (key === 'timers') {
    const oldArr = filterSyncableTimers(
      Array.isArray(oldValue) ? (oldValue as TimerItem[]) : []
    );
    const newArr = filterSyncableTimers(
      Array.isArray(newValue) ? (newValue as TimerItem[]) : []
    );
    const oldMap = new Map<string, RemoteTimerDoc>();
    const newMap = new Map<string, RemoteTimerDoc>();
    oldArr.forEach((t, idx) => {
      if (t?.id)
        oldMap.set(
          t.id,
          timerToRemoteDoc(t, idx, effectiveUserId, clientId, now)
        );
    });
    newArr.forEach((t, idx) => {
      if (t?.id)
        newMap.set(
          t.id,
          timerToRemoteDoc(t, idx, effectiveUserId, clientId, now)
        );
    });
    diffMap('timers', oldMap, newMap);
  } else if (key === 'themeSettings' || key === 'isTabBarPinned') {
    if (stableStringify(oldValue) !== stableStringify(newValue)) {
      const prevOutbox = meta.outbox[
        entityKey('user_preferences', 'preferences')
      ]?.record as RemotePreferencesDoc | undefined;
      const prevVer =
        meta.itemVersions[entityKey('user_preferences', 'preferences')]
          ?.updatedAt || 0;

      const themeSettings: ThemeSettings =
        key === 'themeSettings'
          ? (newValue as ThemeSettings) || DEFAULT_THEME_SETTINGS
          : (currentLocalRaw.themeSettings as ThemeSettings) ||
            DEFAULT_THEME_SETTINGS;
      const isTabBarPinned: boolean =
        key === 'isTabBarPinned'
          ? Boolean(newValue)
          : typeof currentLocalRaw.isTabBarPinned === 'boolean'
          ? (currentLocalRaw.isTabBarPinned as boolean)
          : true;

      const themeUpdatedAt =
        key === 'themeSettings'
          ? now
          : prevOutbox?.theme_updated_at ?? prevVer;
      const tabBarUpdatedAt =
        key === 'isTabBarPinned'
          ? now
          : prevOutbox?.tab_bar_updated_at ?? prevVer;

      const prefDoc = preferencesToRemoteDoc(
        themeSettings,
        isTabBarPinned,
        themeUpdatedAt,
        tabBarUpdatedAt,
        effectiveUserId,
        clientId,
        now
      );

      enqueueMutation({
        meta,
        collection: 'user_preferences',
        itemId: 'preferences',
        op: 'upsert',
        record: prefDoc,
        userId: effectiveUserId,
        now,
        enqueueToOutbox,
      });
      mutated.add('user_preferences');
    }
  }

  const mutatedCollections = Array.from(mutated);
  return {
    changed: mutatedCollections.length > 0,
    mutatedCollections,
    hasNoteMutation: mutated.has('notes'),
    hasDiscreteMutation: mutatedCollections.some((c) => c !== 'notes'),
  };
}

// ============================================================================
// Application d'événements distants (Realtime & Pull Delta) sur l'état local
// ============================================================================

export interface ApplyRemoteDocsResult {
  localUpdates: Partial<Record<SyncedStorageKey, unknown>>;
  appliedCollections: SyncCollectionName[];
  ignoredAllAsEcho: boolean;
  missingParentCollections: SyncCollectionName[];
}

function getCollectionMapFromSnapshot(
  snapshot: LocalEntitySnapshot,
  collection: SyncCollectionName
): Map<string, AnyRemoteSyncDoc> {
  return snapshot[collection] as unknown as Map<string, AnyRemoteSyncDoc>;
}

export function applyRemoteDocsToSnapshot(params: {
  localRaw: Record<string, unknown>;
  meta: SyncMetaStoreV2;
  userId: string;
  clientId: string;
  incomingByCollection: Partial<
    Record<SyncCollectionName, AnyRemoteSyncDoc[]>
  >;
  hardDeletedByCollection?: Partial<Record<SyncCollectionName, string[]>>;
  now?: number;
}): ApplyRemoteDocsResult {
  const {
    localRaw,
    meta,
    userId,
    clientId,
    incomingByCollection,
    hardDeletedByCollection = {},
  } = params;
  const now = params.now ?? Date.now();

  const snapshot = extractLocalEntities(localRaw, userId, clientId, now, meta);
  const touchedCollections = new Set<SyncCollectionName>();
  const missingParents = new Set<SyncCollectionName>();
  let processedNonEchoCount = 0;

  // 1. Appliquer d'abord les parents (`todo_lists`, `kanban_boards`) puis les enfants et autres collections
  const orderedCollections: SyncCollectionName[] = [
    'todo_lists',
    'todo_tasks',
    'kanban_boards',
    'kanban_cards',
    'kanban_templates',
    'notes',
    'timers',
    'user_preferences',
  ];

  for (const collection of orderedCollections) {
    const docs = incomingByCollection[collection] || [];
    const targetMap = getCollectionMapFromSnapshot(snapshot, collection);

    for (const doc of docs) {
      if (doc.user_id !== userId) continue;

      if (doc.sync_ts > (meta.cursors[collection] || 0)) {
        meta.cursors[collection] = doc.sync_ts;
      }

      const key = entityKey(collection, doc.item_id);
      const incomingHash = computeCanonicalEntityHash(collection, doc);
      const existingVer = meta.itemVersions[key];

      // Ignorer notre propre écho Realtime si déjà identique localement
      if (
        doc.client_id === clientId &&
        existingVer &&
        existingVer.hash === incomingHash &&
        (existingVer.deletedAt !== null) === (doc.deleted_at !== null)
      ) {
        continue;
      }

      processedNonEchoCount += 1;

      // Protection LWW contre l'écrasement d'une édition locale encore dans l'outbox
      const pendingOutbox = meta.outbox[key];
      const incomingTs = Math.max(
        doc.deleted_at || 0,
        doc.item_updated_at || 0,
        doc.sync_ts || 0
      );
      if (pendingOutbox) {
        const localOutboxTs = Math.max(
          pendingOutbox.record.deleted_at || 0,
          pendingOutbox.record.item_updated_at || 0,
          pendingOutbox.record.sync_ts || 0
        );
        if (localOutboxTs > incomingTs) {
          continue;
        }
        // Le serveur est plus récent : on abandonne la vieille mutation locale
        delete meta.outbox[key];
      }

      if (existingVer) {
        const localKnownTs = Math.max(
          existingVer.deletedAt || 0,
          existingVer.updatedAt || 0
        );
        if (localKnownTs > incomingTs) {
          continue;
        }
      }

      // Fusion par champ pour user_preferences
      if (collection === 'user_preferences') {
        const currentPref = targetMap.get('preferences') as
          | RemotePreferencesDoc
          | undefined;
        const incomingPref = doc as RemotePreferencesDoc;
        const mergedPref: RemotePreferencesDoc = currentPref
          ? {
              ...incomingPref,
              theme_settings:
                incomingPref.theme_updated_at >= currentPref.theme_updated_at
                  ? incomingPref.theme_settings
                  : currentPref.theme_settings,
              theme_updated_at: Math.max(
                incomingPref.theme_updated_at,
                currentPref.theme_updated_at
              ),
              is_tab_bar_pinned:
                incomingPref.tab_bar_updated_at >=
                currentPref.tab_bar_updated_at
                  ? incomingPref.is_tab_bar_pinned
                  : currentPref.is_tab_bar_pinned,
              tab_bar_updated_at: Math.max(
                incomingPref.tab_bar_updated_at,
                currentPref.tab_bar_updated_at
              ),
            }
          : incomingPref;
        const mergedHash = computeCanonicalEntityHash(
          'user_preferences',
          mergedPref
        );
        targetMap.set('preferences', mergedPref);
        meta.itemVersions[key] = {
          updatedAt: incomingTs,
          deletedAt: null,
          hash: mergedHash,
        };
        touchedCollections.add('user_preferences');
        continue;
      }

      if (doc.deleted_at !== null) {
        const existed = targetMap.delete(doc.item_id);
        meta.itemVersions[key] = {
          updatedAt: doc.item_updated_at,
          deletedAt: doc.deleted_at,
          hash: incomingHash,
        };
        if (existed) {
          touchedCollections.add(collection);
        }
      } else {
        // Détection d'un enfant arrivé avant son parent en Realtime
        if (
          collection === 'todo_tasks' &&
          !snapshot.todo_lists.has((doc as RemoteTodoTaskDoc).list_id)
        ) {
          missingParents.add('todo_lists');
        }
        if (
          collection === 'kanban_cards' &&
          !snapshot.kanban_boards.has((doc as RemoteKanbanCardDoc).board_id)
        ) {
          missingParents.add('kanban_boards');
        }

        const prevDoc = targetMap.get(doc.item_id);
        const prevHash = prevDoc
          ? computeCanonicalEntityHash(collection, prevDoc)
          : null;
        targetMap.set(doc.item_id, doc);
        meta.itemVersions[key] = {
          updatedAt: incomingTs,
          deletedAt: null,
          hash: incomingHash,
        };
        if (prevHash !== incomingHash) {
          touchedCollections.add(collection);
        }
      }
    }

    // Gérer d'éventuels hard deletes (`record.deleted`) reçus par Realtime
    const hardDeletedIds = hardDeletedByCollection[collection] || [];
    for (const remoteDocId of hardDeletedIds) {
      let matchedItemId: string | null = null;
      for (const itemId of targetMap.keys()) {
        if (makeRemoteDocId(userId, collection, itemId) === remoteDocId) {
          matchedItemId = itemId;
          break;
        }
      }
      if (!matchedItemId) {
        const prefix = `${userId.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
        if (remoteDocId.startsWith(prefix)) {
          matchedItemId = remoteDocId.slice(prefix.length);
        }
      }
      if (!matchedItemId) continue;

      processedNonEchoCount += 1;
      const key = entityKey(collection, matchedItemId);
      delete meta.outbox[key];
      const existed = targetMap.delete(matchedItemId);
      meta.itemVersions[key] = {
        updatedAt: now,
        deletedAt: now,
        hash: `${collection}:deleted:${matchedItemId}`,
      };
      if (existed) {
        touchedCollections.add(collection);
      }
    }
  }

  if (touchedCollections.size === 0) {
    return {
      localUpdates: {},
      appliedCollections: [],
      ignoredAllAsEcho: processedNonEchoCount === 0,
      missingParentCollections: Array.from(missingParents),
    };
  }

  const materialized = materializeLocalState(snapshot, localRaw);
  const localUpdates: Partial<Record<SyncedStorageKey, unknown>> = {};

  if (
    touchedCollections.has('notes') &&
    stableStringify(materialized.notes) !== stableStringify(localRaw.notes)
  ) {
    localUpdates.notes = materialized.notes;
  }
  if (
    (touchedCollections.has('todo_lists') ||
      touchedCollections.has('todo_tasks')) &&
    stableStringify(materialized.todoLists) !==
      stableStringify(localRaw.todoLists)
  ) {
    localUpdates.todoLists = materialized.todoLists;
  }
  if (
    (touchedCollections.has('kanban_boards') ||
      touchedCollections.has('kanban_cards')) &&
    stableStringify(materialized.kanbans) !== stableStringify(localRaw.kanbans)
  ) {
    localUpdates.kanbans = materialized.kanbans;
  }
  if (
    touchedCollections.has('kanban_templates') &&
    stableStringify(materialized.kanbanTemplates) !==
      stableStringify(localRaw.kanbanTemplates)
  ) {
    localUpdates.kanbanTemplates = materialized.kanbanTemplates;
  }
  if (
    touchedCollections.has('timers') &&
    stableStringify(materialized.timers) !== stableStringify(localRaw.timers)
  ) {
    localUpdates.timers = materialized.timers;
  }
  if (touchedCollections.has('user_preferences')) {
    if (
      stableStringify(materialized.themeSettings) !==
      stableStringify(localRaw.themeSettings)
    ) {
      localUpdates.themeSettings = materialized.themeSettings;
    }
    if (materialized.isTabBarPinned !== localRaw.isTabBarPinned) {
      localUpdates.isTabBarPinned = materialized.isTabBarPinned;
    }
  }

  return {
    localUpdates,
    appliedCollections: Array.from(touchedCollections),
    ignoredAllAsEcho: false,
    missingParentCollections: Array.from(missingParents),
  };
}

// ============================================================================
// Réconciliation complète (Initial / Manuel / 6h / Changement de compte)
// ============================================================================

export interface FullReconcileResult {
  localUpdates: Record<string, unknown>;
  meta: SyncMetaStoreV2;
  pulledCollections: SyncCollectionName[];
  expiredSoftDeleteIds: Array<{
    collection: SyncCollectionName;
    docId: string;
  }>;
}

export function reconcileFullRemoteState(params: {
  isAccountSwitch: boolean;
  localRaw: Record<string, unknown>;
  meta: SyncMetaStoreV2;
  remoteByCollection: Record<SyncCollectionName, AnyRemoteSyncDoc[]>;
  userId: string;
  clientId: string;
  now?: number;
}): FullReconcileResult {
  const {
    isAccountSwitch,
    localRaw,
    remoteByCollection,
    userId,
    clientId,
  } = params;
  const now = params.now ?? Date.now();

  const expiredSoftDeleteIds: Array<{
    collection: SyncCollectionName;
    docId: string;
  }> = [];

  // Indexer les documents distants par collection et item_id + repérer les soft deletes expirés
  const remoteMaps = {} as Record<
    SyncCollectionName,
    Map<string, AnyRemoteSyncDoc>
  >;
  let totalRemoteDocs = 0;
  for (const col of ALL_SYNC_COLLECTIONS) {
    const map = new Map<string, AnyRemoteSyncDoc>();
    for (const doc of remoteByCollection[col] || []) {
      if (doc.user_id !== userId) continue;
      map.set(doc.item_id, doc);
      totalRemoteDocs += 1;
      if (
        doc.deleted_at !== null &&
        now - doc.deleted_at > SOFT_DELETE_TTL_MS
      ) {
        expiredSoftDeleteIds.push({
          collection: col,
          docId: makeRemoteDocId(userId, col, doc.item_id),
        });
      }
    }
    remoteMaps[col] = map;
  }

  // --- CAS 1 : Changement de compte (Compte A -> Compte B) : isolation stricte ---
  if (isAccountSwitch) {
    const nextMeta = createEmptySyncMeta(userId);
    nextMeta.lastFullPullAt = now;
    nextMeta.lastPullAt = now;

    // Compte B entièrement neuf : initialiser avec les données par défaut et les pousser
    if (totalRemoteDocs === 0) {
      const defaultLocalRaw: Record<string, unknown> = {
        notes: DEFAULT_NOTES,
        todoLists: DEFAULT_TODO_LISTS,
        kanbans: DEFAULT_KANBANS,
        kanbanTemplates: DEFAULT_KANBAN_TEMPLATES,
        timers: DEFAULT_TIMERS,
        themeSettings: DEFAULT_THEME_SETTINGS,
        isTabBarPinned: true,
      };
      const defaultSnapshot = extractLocalEntities(
        defaultLocalRaw,
        userId,
        clientId,
        now
      );
      for (const col of ALL_SYNC_COLLECTIONS) {
        const colMap = getCollectionMapFromSnapshot(defaultSnapshot, col);
        for (const [itemId, doc] of colMap) {
          doc.item_updated_at = Math.max(doc.item_updated_at || 0, now);
          doc.sync_ts = now;
          enqueueMutation({
            meta: nextMeta,
            collection: col,
            itemId,
            op: 'upsert',
            record: doc,
            userId,
            now,
            enqueueToOutbox: true,
          });
        }
      }

      const defaultSystemBoard = DEFAULT_KANBANS.find(
        (b) => b.id === TODOS_KANBAN_BOARD_ID || b.isSystemTodosBoard
      );
      const customDefaults = filterSyncableKanbans(DEFAULT_KANBANS);
      return {
        localUpdates: {
          notes: DEFAULT_NOTES,
          activeNoteId: DEFAULT_NOTES[0]?.id || '',
          todoLists: DEFAULT_TODO_LISTS,
          activeTodoListId: DEFAULT_TODO_LISTS[0]?.id || '',
          kanbans: defaultSystemBoard
            ? [defaultSystemBoard, ...customDefaults]
            : customDefaults,
          kanbanTemplates: DEFAULT_KANBAN_TEMPLATES,
          activeKanbanId: TODOS_KANBAN_BOARD_ID,
          timers: DEFAULT_TIMERS,
          themeSettings: DEFAULT_THEME_SETTINGS,
          isTabBarPinned: true,
        },
        meta: nextMeta,
        pulledCollections: [...ALL_SYNC_COLLECTIONS],
        expiredSoftDeleteIds,
      };
    }

    // Compte B existant : charger strictement ses documents actifs
    const remoteSnapshot: LocalEntitySnapshot = {
      notes: new Map(),
      todo_lists: new Map(),
      todo_tasks: new Map(),
      kanban_boards: new Map(),
      kanban_cards: new Map(),
      kanban_templates: new Map(),
      timers: new Map(),
      user_preferences: new Map(),
    };

    for (const col of ALL_SYNC_COLLECTIONS) {
      const target = getCollectionMapFromSnapshot(remoteSnapshot, col);
      let maxTs = 0;
      for (const [itemId, doc] of remoteMaps[col]) {
        maxTs = Math.max(maxTs, doc.sync_ts || doc.item_updated_at || 0);
        const key = entityKey(col, itemId);
        nextMeta.itemVersions[key] = {
          updatedAt: doc.item_updated_at,
          deletedAt: doc.deleted_at,
          hash: computeCanonicalEntityHash(col, doc),
        };
        if (doc.deleted_at === null) {
          target.set(itemId, doc);
        }
      }
      nextMeta.cursors[col] = maxTs;
    }

    const materialized = materializeLocalState(remoteSnapshot, {
      kanbans: DEFAULT_KANBANS,
      timers: [],
      themeSettings: DEFAULT_THEME_SETTINGS,
      isTabBarPinned: true,
    });
    const finalNotes = materialized.notes as NoteItem[];
    const finalLists = materialized.todoLists as TodoList[];

    return {
      localUpdates: {
        ...materialized,
        activeNoteId: finalNotes[0]?.id || '',
        activeTodoListId: finalLists[0]?.id || '',
        activeKanbanId: TODOS_KANBAN_BOARD_ID,
      },
      meta: nextMeta,
      pulledCollections: [...ALL_SYNC_COLLECTIONS],
      expiredSoftDeleteIds,
    };
  }

  // --- CAS 2 : Même compte ou première connexion — Fusion LWW granulaire par entité ---
  const meta = params.meta;
  meta.userId = userId;

  const localSnapshot = extractLocalEntities(
    localRaw,
    userId,
    clientId,
    now,
    meta
  );
  const mergedSnapshot: LocalEntitySnapshot = {
    notes: new Map(),
    todo_lists: new Map(),
    todo_tasks: new Map(),
    kanban_boards: new Map(),
    kanban_cards: new Map(),
    kanban_templates: new Map(),
    timers: new Map(),
    user_preferences: new Map(),
  };

  const pulledCollections = new Set<SyncCollectionName>();

  for (const col of ALL_SYNC_COLLECTIONS) {
    const localMap = getCollectionMapFromSnapshot(localSnapshot, col);
    const remoteMap = remoteMaps[col];
    const targetMap = getCollectionMapFromSnapshot(mergedSnapshot, col);

    let maxRemoteTs = meta.cursors[col] || 0;
    for (const rDoc of remoteMap.values()) {
      maxRemoteTs = Math.max(maxRemoteTs, rDoc.sync_ts || rDoc.item_updated_at || 0);
    }
    meta.cursors[col] = maxRemoteTs;

    const allIds = new Set<string>([
      ...Array.from(localMap.keys()),
      ...Array.from(remoteMap.keys()),
    ]);

    for (const itemId of allIds) {
      const key = entityKey(col, itemId);
      const lDoc = localMap.get(itemId);
      const rDoc = remoteMap.get(itemId);
      const outboxEntry = meta.outbox[key];
      const storedVer = meta.itemVersions[key];

      // Cas spécial user_preferences : fusion par champ
      if (col === 'user_preferences') {
        const lPref = lDoc as RemotePreferencesDoc | undefined;
        const rPref = rDoc as RemotePreferencesDoc | undefined;
        if (lPref && rPref) {
          const mergedPref: RemotePreferencesDoc = {
            ...rPref,
            theme_settings:
              lPref.theme_updated_at > rPref.theme_updated_at
                ? lPref.theme_settings
                : rPref.theme_settings,
            theme_updated_at: Math.max(
              lPref.theme_updated_at,
              rPref.theme_updated_at
            ),
            is_tab_bar_pinned:
              lPref.tab_bar_updated_at > rPref.tab_bar_updated_at
                ? lPref.is_tab_bar_pinned
                : rPref.is_tab_bar_pinned,
            tab_bar_updated_at: Math.max(
              lPref.tab_bar_updated_at,
              rPref.tab_bar_updated_at
            ),
            item_updated_at: Math.max(
              lPref.item_updated_at,
              rPref.item_updated_at
            ),
            sync_ts: now,
            client_id: clientId,
          };
          const mergedHash = computeCanonicalEntityHash(col, mergedPref);
          const remoteHash = computeCanonicalEntityHash(col, rPref);
          const localHash = computeCanonicalEntityHash(col, lPref);
          targetMap.set('preferences', mergedPref);
          meta.itemVersions[key] = {
            updatedAt: mergedPref.item_updated_at,
            deletedAt: null,
            hash: mergedHash,
          };
          if (mergedHash !== localHash) pulledCollections.add(col);
          if (mergedHash !== remoteHash) {
            enqueueMutation({
              meta,
              collection: col,
              itemId: 'preferences',
              op: 'upsert',
              record: mergedPref,
              userId,
              now,
              enqueueToOutbox: true,
            });
          } else {
            delete meta.outbox[key];
          }
        } else if (lPref && !rPref) {
          lPref.sync_ts = now;
          targetMap.set('preferences', lPref);
          enqueueMutation({
            meta,
            collection: col,
            itemId: 'preferences',
            op: 'upsert',
            record: lPref,
            userId,
            now,
            enqueueToOutbox: true,
          });
        } else if (!lPref && rPref) {
          targetMap.set('preferences', rPref);
          meta.itemVersions[key] = {
            updatedAt: rPref.item_updated_at,
            deletedAt: null,
            hash: computeCanonicalEntityHash(col, rPref),
          };
          pulledCollections.add(col);
        }
        continue;
      }

      const lUpd = Math.max(
        lDoc?.item_updated_at || 0,
        outboxEntry?.op === 'upsert' ? outboxEntry.record.item_updated_at : 0,
        storedVer?.updatedAt || 0
      );
      const lDel = Math.max(
        outboxEntry?.op === 'soft_delete'
          ? outboxEntry.record.deleted_at || 0
          : 0,
        storedVer?.deletedAt || 0
      );
      const rUpd = rDoc ? Math.max(rDoc.item_updated_at || 0, rDoc.sync_ts || 0) : 0;
      const rDel = rDoc?.deleted_at || 0;

      if (lDoc && rDoc) {
        if (rDoc.deleted_at !== null) {
          if (rDel >= lUpd) {
            // Supprimé à distance plus récemment : supprimer localement
            delete meta.outbox[key];
            meta.itemVersions[key] = {
              updatedAt: rDoc.item_updated_at,
              deletedAt: rDoc.deleted_at,
              hash: computeCanonicalEntityHash(col, rDoc),
            };
            pulledCollections.add(col);
          } else {
            // Recréé / modifié localement plus récemment : repousser l'actif
            const activeDoc: AnyRemoteSyncDoc = {
              ...lDoc,
              item_updated_at: Math.max(lUpd, now),
              deleted_at: null,
              sync_ts: now,
              client_id: clientId,
            };
            targetMap.set(itemId, activeDoc);
            enqueueMutation({
              meta,
              collection: col,
              itemId,
              op: 'upsert',
              record: activeDoc,
              userId,
              now,
              enqueueToOutbox: true,
            });
          }
          continue;
        }

        const lHash = computeCanonicalEntityHash(col, lDoc);
        const rHash = computeCanonicalEntityHash(col, rDoc);
        if (lHash === rHash) {
          targetMap.set(itemId, rDoc);
          delete meta.outbox[key];
          meta.itemVersions[key] = {
            updatedAt: Math.max(lUpd, rUpd),
            deletedAt: null,
            hash: rHash,
          };
          continue;
        }

        if (lUpd > rUpd) {
          const pushDoc: AnyRemoteSyncDoc = {
            ...lDoc,
            item_updated_at: lUpd,
            deleted_at: null,
            sync_ts: now,
            client_id: clientId,
          };
          targetMap.set(itemId, pushDoc);
          enqueueMutation({
            meta,
            collection: col,
            itemId,
            op: 'upsert',
            record: pushDoc,
            userId,
            now,
            enqueueToOutbox: true,
          });
        } else {
          targetMap.set(itemId, rDoc);
          delete meta.outbox[key];
          meta.itemVersions[key] = {
            updatedAt: rUpd,
            deletedAt: null,
            hash: rHash,
          };
          pulledCollections.add(col);
        }
      } else if (lDoc && !rDoc) {
        // Élément présent uniquement en local : le pousser sur Zenbase
        const pushDoc: AnyRemoteSyncDoc = {
          ...lDoc,
          item_updated_at: Math.max(lUpd, now),
          deleted_at: null,
          sync_ts: now,
          client_id: clientId,
        };
        targetMap.set(itemId, pushDoc);
        enqueueMutation({
          meta,
          collection: col,
          itemId,
          op: 'upsert',
          record: pushDoc,
          userId,
          now,
          enqueueToOutbox: true,
        });
      } else if (!lDoc && rDoc) {
        if (rDoc.deleted_at !== null) {
          // Déjà supprimé des deux côtés
          delete meta.outbox[key];
          meta.itemVersions[key] = {
            updatedAt: rDoc.item_updated_at,
            deletedAt: rDoc.deleted_at,
            hash: computeCanonicalEntityHash(col, rDoc),
          };
          continue;
        }
        if (lDel > rUpd) {
          // Supprimé localement plus récemment que la version distante : conserver le soft delete dans l'outbox
          const deletedDoc: AnyRemoteSyncDoc = {
            ...rDoc,
            item_updated_at: lDel,
            deleted_at: lDel,
            sync_ts: now,
            client_id: clientId,
          };
          enqueueMutation({
            meta,
            collection: col,
            itemId,
            op: 'soft_delete',
            record: deletedDoc,
            userId,
            now,
            enqueueToOutbox: true,
          });
          continue;
        }
        // Nouveau document distant à importer localement
        targetMap.set(itemId, rDoc);
        delete meta.outbox[key];
        meta.itemVersions[key] = {
          updatedAt: rUpd,
          deletedAt: null,
          hash: computeCanonicalEntityHash(col, rDoc),
        };
        pulledCollections.add(col);
      }
    }
  }

  meta.lastFullPullAt = now;
  meta.lastPullAt = now;

  const materialized = materializeLocalState(mergedSnapshot, localRaw);
  const localUpdates: Record<string, unknown> = {};
  for (const storageKey of SYNCED_STORAGE_KEYS) {
    if (
      stableStringify(materialized[storageKey]) !==
      stableStringify(localRaw[storageKey])
    ) {
      localUpdates[storageKey] = materialized[storageKey];
    }
  }

  return {
    localUpdates,
    meta,
    pulledCollections: Array.from(pulledCollections),
    expiredSoftDeleteIds,
  };
}

// ============================================================================
// Couche réseau Zenbase (Pagination, Outbox Flush, Purge, Realtime, Cycle Sync)
// ============================================================================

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

function isCollectionNotFoundError(error: string | null | undefined): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes('404') ||
    lower.includes('not found') ||
    lower.includes('introuvable')
  );
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function fetchCollectionRecords(params: {
  client: Zenbase;
  collection: SyncCollectionName;
  userId: string;
  sinceSyncTs?: number;
}): Promise<{
  docs: AnyRemoteSyncDoc[];
  error: string | null;
  unauthorized: boolean;
  offline: boolean;
}> {
  const { client, collection, userId, sinceSyncTs } = params;
  const allDocs: AnyRemoteSyncDoc[] = [];
  let offset = 0;

  while (true) {
    const query = client
      .collection<AnyRemoteSyncDoc>(collection)
      .where('user_id', '==', userId)
      .limit(COLLECTION_PAGE_SIZE)
      .offset(offset);

    if (typeof sinceSyncTs === 'number' && sinceSyncTs > 0) {
      query.where('sync_ts', '>', sinceSyncTs);
    }

    const res = await query.get();
    if (res.error) {
      // Une collection pas encore créée côté Zenbase équivaut à une collection vide
      if (isCollectionNotFoundError(res.error)) {
        return {
          docs: allDocs,
          error: null,
          unauthorized: false,
          offline: false,
        };
      }
      const unauthorized = isAuthErrorMessage(res.error);
      const offline = !unauthorized && isNetworkErrorMessage(res.error);
      return {
        docs: [],
        error: unauthorized
          ? 'Session expirée, veuillez vous reconnecter.'
          : offline
          ? 'Serveur Zenbase inaccessible (mode hors-ligne).'
          : res.error,
        unauthorized,
        offline,
      };
    }

    const batch = res.data || [];
    for (const rawDoc of batch) {
      const parsed = parseRemoteEntityDoc(collection, rawDoc);
      if (parsed) {
        allDocs.push(parsed);
      }
    }

    if (batch.length < COLLECTION_PAGE_SIZE) {
      break;
    }
    offset += COLLECTION_PAGE_SIZE;
  }

  return {
    docs: allDocs,
    error: null,
    unauthorized: false,
    offline: false,
  };
}

export async function flushOutbox(params: {
  client: Zenbase;
  meta: SyncMetaStoreV2;
  userId: string;
  storage?: StorageAdapter;
  now?: number;
}): Promise<{
  pushedCount: number;
  unauthorized: boolean;
  offline: boolean;
  error: string | null;
  latestMeta: SyncMetaStoreV2;
}> {
  const { client, meta, userId, storage } = params;
  const entries = Object.entries(meta.outbox);
  if (entries.length === 0) {
    return {
      pushedCount: 0,
      unauthorized: false,
      offline: false,
      error: null,
      latestMeta: meta,
    };
  }

  const now = params.now ?? Date.now();
  const outcomes = await runWithConcurrency(
    entries,
    OUTBOX_CONCURRENCY,
    async ([key, entry]) => {
      const payload: AnyRemoteSyncDoc = {
        ...entry.record,
        user_id: userId,
        sync_ts: Math.max(entry.record.sync_ts || 0, now),
      };
      const docId = makeRemoteDocId(userId, entry.collection, entry.itemId);
      const res = await client
        .collection<AnyRemoteSyncDoc>(entry.collection)
        .upsert(docId, payload, true);
      return { key, entry, payload, res };
    }
  );

  // Relire les métadonnées les plus fraîches pour ne jamais écraser une frappe survenue pendant l'envoi HTTP
  let targetMeta = meta;
  if (storage) {
    const freshRaw = await storage.get([SYNC_META_KEY]);
    const freshMeta = normalizeSyncMeta(freshRaw[SYNC_META_KEY], userId);
    if (freshMeta.userId === userId) {
      targetMeta = freshMeta;
      // Fusionner les curseurs et horodatages connus
      for (const col of ALL_SYNC_COLLECTIONS) {
        targetMeta.cursors[col] = Math.max(
          targetMeta.cursors[col] || 0,
          meta.cursors[col] || 0
        );
      }
      targetMeta.lastFullPullAt = Math.max(
        targetMeta.lastFullPullAt,
        meta.lastFullPullAt
      );
      targetMeta.lastPullAt = Math.max(targetMeta.lastPullAt, meta.lastPullAt);
      targetMeta.lastPurgeAt = Math.max(
        targetMeta.lastPurgeAt,
        meta.lastPurgeAt
      );
    }
  }

  let pushedCount = 0;
  let unauthorized = false;
  let offline = false;
  let firstError: string | null = null;

  for (const { key, entry, payload, res } of outcomes) {
    if (res.error) {
      console.warn(
        `[KronoTab Sync] Échec upsert (${entry.collection}/${entry.itemId}):`,
        res.error
      );
      if (!firstError) {
        firstError = `[${entry.collection}] ${res.error}`;
      }
      if (isAuthErrorMessage(res.error)) {
        unauthorized = true;
      } else if (isNetworkErrorMessage(res.error)) {
        offline = true;
      }
      continue;
    }

    pushedCount += 1;
    // Ne retire l'entrée que si aucune nouvelle édition plus récente n'a remplacé l'outbox pendant l'envoi HTTP
    const current = targetMeta.outbox[key];
    if (current && current.enqueuedAt <= entry.enqueuedAt) {
      delete targetMeta.outbox[key];
    }
    const existingVer = targetMeta.itemVersions[key];
    const existingVerTs = existingVer
      ? Math.max(existingVer.updatedAt || 0, existingVer.deletedAt || 0)
      : 0;
    const payloadTs = Math.max(
      payload.item_updated_at || 0,
      payload.deleted_at || 0
    );
    if (!existingVer || payloadTs >= existingVerTs) {
      targetMeta.itemVersions[key] = {
        updatedAt: payload.item_updated_at,
        deletedAt: payload.deleted_at,
        hash: computeCanonicalEntityHash(entry.collection, payload),
      };
    }
    if (payload.sync_ts > (targetMeta.cursors[entry.collection] || 0)) {
      targetMeta.cursors[entry.collection] = payload.sync_ts;
    }
  }

  return {
    pushedCount,
    unauthorized,
    offline,
    error: unauthorized
      ? 'Session expirée, veuillez vous reconnecter.'
      : offline
      ? 'Serveur Zenbase inaccessible (mode hors-ligne).'
      : firstError,
    latestMeta: targetMeta,
  };
}

export async function purgeExpiredSoftDeletes(params: {
  client: Zenbase;
  items: Array<{ collection: SyncCollectionName; docId: string }>;
}): Promise<number> {
  const { client, items } = params;
  if (items.length === 0) return 0;

  let purged = 0;
  await runWithConcurrency(items, OUTBOX_CONCURRENCY, async ({ collection, docId }) => {
    const res = await client.collection(collection).delete(docId);
    if (!res.error) {
      purged += 1;
    }
  });
  return purged;
}

/**
 * Applique directement un événement Realtime Zenbase (`record.created` / `record.updated` / `record.deleted`)
 * pour une collection granulaire spécifique, sans requête HTTP supplémentaire.
 */
export async function applyRealtimeEntityEvent(options: {
  session: StoredAuthSession;
  collection: SyncCollectionName;
  eventName: 'record.created' | 'record.updated' | 'record.deleted' | 'collection.deleted';
  record: unknown;
  recordId?: string | null;
  storage?: StorageAdapter;
  onBeforeApplyRemote?: () => void;
  onAfterApplyRemote?: () => void;
}): Promise<{
  applied: boolean;
  ignoredEcho: boolean;
  missingParentCollections: SyncCollectionName[];
}> {
  const storage = options.storage ?? defaultStorageAdapter;
  const clientId = await getOrCreateSyncClientId(storage);

  const localRaw = await storage.get([...SYNCED_STORAGE_KEYS, SYNC_META_KEY]);
  const meta = normalizeSyncMeta(
    localRaw[SYNC_META_KEY],
    options.session.user.id
  );

  // Ne pas appliquer un événement sur l'espace local d'un autre compte avant le switch initial
  if (meta.userId && meta.userId !== options.session.user.id) {
    return {
      applied: false,
      ignoredEcho: true,
      missingParentCollections: [],
    };
  }
  meta.userId = options.session.user.id;

  const incomingByCollection: Partial<
    Record<SyncCollectionName, AnyRemoteSyncDoc[]>
  > = {};
  const hardDeletedByCollection: Partial<Record<SyncCollectionName, string[]>> =
    {};

  if (options.eventName === 'record.deleted') {
    if (!options.recordId) {
      return {
        applied: false,
        ignoredEcho: true,
        missingParentCollections: [],
      };
    }
    hardDeletedByCollection[options.collection] = [options.recordId];
  } else {
    const parsed = parseRemoteEntityDoc(options.collection, options.record);
    if (!parsed || parsed.user_id !== options.session.user.id) {
      return {
        applied: false,
        ignoredEcho: true,
        missingParentCollections: [],
      };
    }
    incomingByCollection[options.collection] = [parsed];
  }

  const now = Date.now();
  const result = applyRemoteDocsToSnapshot({
    localRaw,
    meta,
    userId: options.session.user.id,
    clientId,
    incomingByCollection,
    hardDeletedByCollection,
    now,
  });

  meta.lastPullAt = now;

  if (Object.keys(result.localUpdates).length > 0) {
    options.onBeforeApplyRemote?.();
    try {
      await storage.set({
        ...result.localUpdates,
        [SYNC_META_KEY]: meta,
      });
    } finally {
      options.onAfterApplyRemote?.();
    }
  } else if (!result.ignoredAllAsEcho) {
    await storage.set({ [SYNC_META_KEY]: meta });
  }

  return {
    applied: Object.keys(result.localUpdates).length > 0,
    ignoredEcho: result.ignoredAllAsEcho,
    missingParentCollections: result.missingParentCollections,
  };
}

/**
 * Exécute un cycle de synchronisation granulaire (push_only, delta ou full).
 */
export async function runGranularSync(options: {
  session: StoredAuthSession;
  mode?: 'auto' | 'full' | 'delta' | 'push_only';
  collections?: SyncCollectionName[];
  realtimeConnected?: boolean;
  fullReconcileIntervalMs?: number;
  client?: Zenbase;
  storage?: StorageAdapter;
  onBeforeApplyRemote?: () => void;
  onAfterApplyRemote?: () => void;
}): Promise<GranularSyncOutcome> {
  const {
    session,
    mode = 'auto',
    collections,
    realtimeConnected = false,
    fullReconcileIntervalMs,
  } = options;
  const storage = options.storage ?? defaultStorageAdapter;

  if (!options.client && !isZenbaseConfigured(DEFAULT_ZENBASE_CONFIG)) {
    return {
      ok: false,
      offline: false,
      unauthorized: false,
      error: 'Configuration Zenbase manquante.',
      pulledCollections: [],
      pushedCount: 0,
    };
  }

  const client =
    options.client ??
    getSharedZenbaseClient(DEFAULT_ZENBASE_CONFIG, session.token);
  const clientId = await getOrCreateSyncClientId(storage);

  const localRaw = await storage.get([...SYNCED_STORAGE_KEYS, SYNC_META_KEY]);
  const existingMeta = normalizeSyncMeta(localRaw[SYNC_META_KEY], null);
  const isAccountSwitch = Boolean(
    existingMeta.userId && existingMeta.userId !== session.user.id
  );
  const meta = isAccountSwitch
    ? createEmptySyncMeta(session.user.id)
    : existingMeta;
  meta.userId = session.user.id;

  const now = Date.now();
  const hasBaseline = meta.lastFullPullAt > 0;
  const outboxCount = Object.keys(meta.outbox).length;

  // 1. Voie rapide PUSH-ONLY (0 GET) : pousse uniquement les mutations en attente
  const shouldUsePushOnly =
    !isAccountSwitch &&
    hasBaseline &&
    (mode === 'push_only' ||
      (mode === 'auto' && outboxCount > 0 && realtimeConnected));

  if (shouldUsePushOnly) {
    if (outboxCount === 0) {
      return {
        ok: true,
        offline: false,
        unauthorized: false,
        error: null,
        pulledCollections: [],
        pushedCount: 0,
        strategy: 'noop',
      };
    }

    const pushRes = await flushOutbox({
      client,
      meta,
      userId: session.user.id,
      storage,
      now,
    });
    await storage.set({ [SYNC_META_KEY]: pushRes.latestMeta });

    return {
      ok: !pushRes.error,
      offline: pushRes.offline,
      unauthorized: pushRes.unauthorized,
      error: pushRes.error,
      pulledCollections: [],
      pushedCount: pushRes.pushedCount,
      strategy: 'push_only',
    };
  }

  // 2. Déterminer Pull Complet vs Pull Delta (pas de full pull périodique automatique)
  const targetCollections =
    collections && collections.length > 0 ? collections : ALL_SYNC_COLLECTIONS;
  const needsFullPull =
    isAccountSwitch ||
    mode === 'full' ||
    !hasBaseline ||
    (typeof fullReconcileIntervalMs === 'number' &&
      !collections &&
      now - meta.lastFullPullAt > fullReconcileIntervalMs);

  // 3. Charger les collections distantes en parallèle (delta ou complet)
  const fetched = await Promise.all(
    targetCollections.map(async (collection) => {
      const cursor = meta.cursors[collection] || 0;
      const sinceSyncTs =
        !needsFullPull && cursor > 0
          ? Math.max(0, cursor - DELTA_PULL_SKEW_MS)
          : undefined;
      const res = await fetchCollectionRecords({
        client,
        collection,
        userId: session.user.id,
        sinceSyncTs,
      });
      return { collection, res };
    })
  );

  for (const { res } of fetched) {
    if (res.error) {
      return {
        ok: false,
        offline: res.offline,
        unauthorized: res.unauthorized,
        error: res.error,
        pulledCollections: [],
        pushedCount: 0,
      };
    }
  }

  // --- Mode FULL ou ACCOUNT SWITCH ---
  if (needsFullPull) {
    const remoteByCollection = {} as Record<
      SyncCollectionName,
      AnyRemoteSyncDoc[]
    >;
    for (const col of ALL_SYNC_COLLECTIONS) {
      remoteByCollection[col] = [];
    }
    for (const { collection, res } of fetched) {
      remoteByCollection[collection] = res.docs;
    }

    const reconciled = reconcileFullRemoteState({
      isAccountSwitch,
      localRaw,
      meta,
      remoteByCollection,
      userId: session.user.id,
      clientId,
      now,
    });

    if (Object.keys(reconciled.localUpdates).length > 0) {
      options.onBeforeApplyRemote?.();
      try {
        await storage.set({
          ...reconciled.localUpdates,
          [SYNC_META_KEY]: reconciled.meta,
        });
      } finally {
        options.onAfterApplyRemote?.();
      }
    } else {
      await storage.set({ [SYNC_META_KEY]: reconciled.meta });
    }

    const pushRes = await flushOutbox({
      client,
      meta: reconciled.meta,
      userId: session.user.id,
      storage,
      now,
    });
    const finalMeta = pushRes.latestMeta;

    // Purge périodique des soft deletes expirés (> 30 jours), au plus 1x / 24 h
    let purgedCount = 0;
    if (
      !pushRes.error &&
      reconciled.expiredSoftDeleteIds.length > 0 &&
      now - finalMeta.lastPurgeAt > PURGE_INTERVAL_MS
    ) {
      purgedCount = await purgeExpiredSoftDeletes({
        client,
        items: reconciled.expiredSoftDeleteIds,
      });
      finalMeta.lastPurgeAt = now;
    }

    await storage.set({ [SYNC_META_KEY]: finalMeta });

    return {
      ok: !pushRes.error,
      offline: pushRes.offline,
      unauthorized: pushRes.unauthorized,
      error: pushRes.error,
      pulledCollections: reconciled.pulledCollections,
      pushedCount: pushRes.pushedCount,
      purgedCount,
      strategy: isAccountSwitch ? 'account_switch' : 'full',
    };
  }

  // --- Mode DELTA (léger, inclut les soft deletes via `deleted_at`) ---
  const incomingByCollection: Partial<
    Record<SyncCollectionName, AnyRemoteSyncDoc[]>
  > = {};
  for (const { collection, res } of fetched) {
    if (res.docs.length > 0) {
      incomingByCollection[collection] = res.docs;
    }
  }

  const applied = applyRemoteDocsToSnapshot({
    localRaw,
    meta,
    userId: session.user.id,
    clientId,
    incomingByCollection,
    now,
  });

  meta.lastPullAt = now;

  if (Object.keys(applied.localUpdates).length > 0) {
    options.onBeforeApplyRemote?.();
    try {
      await storage.set({
        ...applied.localUpdates,
        [SYNC_META_KEY]: meta,
      });
    } finally {
      options.onAfterApplyRemote?.();
    }
  } else {
    await storage.set({ [SYNC_META_KEY]: meta });
  }

  const pushRes = await flushOutbox({
    client,
    meta,
    userId: session.user.id,
    storage,
    now,
  });
  await storage.set({ [SYNC_META_KEY]: pushRes.latestMeta });

  return {
    ok: !pushRes.error,
    offline: pushRes.offline,
    unauthorized: pushRes.unauthorized,
    error: pushRes.error,
    pulledCollections: applied.appliedCollections,
    pushedCount: pushRes.pushedCount,
    strategy: 'delta',
  };
}

export async function readSyncSettings(
  storage: StorageAdapter = defaultStorageAdapter
): Promise<ZenbaseSyncSettings> {
  const res = await storage.get([SYNC_SETTINGS_KEY]);
  const raw = res[SYNC_SETTINGS_KEY] as
    | Partial<ZenbaseSyncSettings>
    | undefined;
  return {
    ...DEFAULT_ZENBASE_SYNC_SETTINGS,
    ...(raw || {}),
  };
}

export async function writeSyncState(
  patch: Partial<ZenbaseSyncState>,
  storage: StorageAdapter = defaultStorageAdapter
): Promise<ZenbaseSyncState> {
  const res = await storage.get([SYNC_STATE_KEY]);
  const current = {
    ...DEFAULT_ZENBASE_SYNC_STATE,
    ...((res[SYNC_STATE_KEY] as Partial<ZenbaseSyncState>) || {}),
  };
  const next: ZenbaseSyncState = { ...current, ...patch };
  await storage.set({ [SYNC_STATE_KEY]: next });
  return next;
}
