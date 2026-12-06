import {
  KanbanCardColor,
  NoteEditorSettings,
  Priority,
  SyncCollectionName,
  SyncDomain,
  ThemeSettings,
  TimerSoundId,
  TimerStatus,
  TodoStatus,
  TodoTask,
} from './types';

export const SYNC_META_SCHEMA_VERSION = 2;

export const ALL_SYNC_COLLECTIONS: SyncCollectionName[] = [
  'notes',
  'todo_lists',
  'todo_tasks',
  'kanban_boards',
  'kanban_cards',
  'kanban_templates',
  'timers',
  'user_preferences',
];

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

export interface BaseSyncDoc {
  user_id: string;
  item_id: string;
  item_updated_at: number;
  deleted_at: number | null;
  sync_ts: number;
  client_id: string;
}

export interface RemoteNoteDoc extends BaseSyncDoc {
  title: string;
  content: string;
  pinned: boolean;
  color: KanbanCardColor | 'default';
  note_updated_at: number;
  font_size?: number;
  editor_settings?: NoteEditorSettings;
  ignored_spell_words?: string[];
}

export interface RemoteTodoListDoc extends BaseSyncDoc {
  title: string;
  position: number;
}

export interface RemoteTodoTaskDoc extends BaseSyncDoc {
  list_id: string;
  position: number;
  text: string;
  description: string;
  duration_minutes?: number;
  status: TodoStatus;
  completed: boolean;
  priority: Priority;
  created_at_ms: number;
  collapsed?: boolean;
  children?: TodoTask[];
}

export interface RemoteKanbanColumnMeta {
  id: string;
  title: string;
}

export interface RemoteKanbanBoardDoc extends BaseSyncDoc {
  title: string;
  created_at_ms?: number;
  position: number;
  columns: RemoteKanbanColumnMeta[];
}

export interface RemoteKanbanCardDoc extends BaseSyncDoc {
  board_id: string;
  column_id: string;
  position: number;
  title: string;
  description: string;
  tag: string;
  color: KanbanCardColor;
  duration_minutes?: number;
}

export interface RemoteKanbanTemplateDoc extends BaseSyncDoc {
  name: string;
  columns: string[];
  is_default: boolean;
  position: number;
}

export interface RemoteTimerDoc extends BaseSyncDoc {
  label: string;
  duration_seconds: number;
  remaining_seconds: number;
  status: TimerStatus;
  end_time: number | null;
  sound_id: TimerSoundId;
  repeat_alarm: boolean;
  position: number;
}

export interface RemotePreferencesDoc extends BaseSyncDoc {
  theme_settings: ThemeSettings;
  theme_updated_at: number;
  is_tab_bar_pinned: boolean;
  tab_bar_updated_at: number;
}

export type AnyRemoteSyncDoc =
  | RemoteNoteDoc
  | RemoteTodoListDoc
  | RemoteTodoTaskDoc
  | RemoteKanbanBoardDoc
  | RemoteKanbanCardDoc
  | RemoteKanbanTemplateDoc
  | RemoteTimerDoc
  | RemotePreferencesDoc;

export type SyncOutboxOp = 'upsert' | 'soft_delete';

export interface SyncOutboxEntry {
  collection: SyncCollectionName;
  itemId: string;
  docId: string;
  op: SyncOutboxOp;
  record: AnyRemoteSyncDoc;
  enqueuedAt: number;
}

export interface SyncItemVersion {
  updatedAt: number;
  deletedAt: number | null;
  hash: string;
}

export interface SyncMetaStoreV2 {
  schemaVersion: 2;
  userId: string | null;
  cursors: Record<SyncCollectionName, number>;
  itemVersions: Record<string, SyncItemVersion>;
  outbox: Record<string, SyncOutboxEntry>;
  lastFullPullAt: number;
  lastPullAt: number;
  lastPurgeAt: number;
}

export interface LocalEntitySnapshot {
  notes: Map<string, RemoteNoteDoc>;
  todo_lists: Map<string, RemoteTodoListDoc>;
  todo_tasks: Map<string, RemoteTodoTaskDoc>;
  kanban_boards: Map<string, RemoteKanbanBoardDoc>;
  kanban_cards: Map<string, RemoteKanbanCardDoc>;
  kanban_templates: Map<string, RemoteKanbanTemplateDoc>;
  timers: Map<string, RemoteTimerDoc>;
  user_preferences: Map<string, RemotePreferencesDoc>;
}

export interface GranularSyncOutcome {
  ok: boolean;
  offline: boolean;
  unauthorized: boolean;
  error: string | null;
  pulledCollections: SyncCollectionName[];
  pushedCount: number;
  purgedCount?: number;
  strategy?: 'push_only' | 'delta' | 'full' | 'account_switch' | 'noop';
}

export function collectionToDomain(collection: SyncCollectionName): SyncDomain {
  switch (collection) {
    case 'notes':
      return 'notes';
    case 'todo_lists':
    case 'todo_tasks':
      return 'todos';
    case 'kanban_boards':
    case 'kanban_cards':
    case 'kanban_templates':
      return 'kanbans';
    case 'timers':
      return 'timers';
    case 'user_preferences':
      return 'preferences';
  }
}

export function entityKey(
  collection: SyncCollectionName,
  itemId: string
): string {
  return `${collection}::${itemId}`;
}

export function makeRemoteDocId(
  userId: string,
  collection: SyncCollectionName,
  itemId: string
): string {
  const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (collection === 'user_preferences') {
    // Évite toute collision de clé primaire globale avec `user_profiles` (`safeUid`)
    // et avec l'ancien document `user_sync_data` (`${safeUid}__preferences`).
    return `${safeUid}__user_preferences`;
  }
  const safeItem = itemId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${safeUid}__${safeItem}`;
}
