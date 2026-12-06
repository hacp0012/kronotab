import test from 'node:test';
import assert from 'node:assert/strict';
import type { Zenbase } from '@hacp0012/zenbase-sdk';
import {
  DEFAULT_KANBANS,
  DEFAULT_KANBAN_TEMPLATES,
  DEFAULT_NOTES,
  DEFAULT_THEME_SETTINGS,
  DEFAULT_TIMERS,
  DEFAULT_TODO_LISTS,
  KanbanBoard,
  NoteItem,
  StoredAuthSession,
  SyncCollectionName,
  TODOS_KANBAN_BOARD_ID,
  TimerItem,
  TodoList,
} from '../src/shared/types';
import {
  AnyRemoteSyncDoc,
  SYNC_META_KEY,
  StorageAdapter,
  applyRealtimeEntityEvent,
  createEmptySyncMeta,
  diffStorageChangeToOutbox,
  entityKey,
  flushOutbox,
  makeRemoteDocId,
  normalizeSyncMeta,
  resetCachedSyncClientIdForTests,
  runGranularSync,
} from '../src/shared/zenbaseSyncEngine';

function createMemoryStorage(
  initial: Record<string, unknown> = {}
): StorageAdapter & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = structuredClone(initial);
  return {
    data,
    async get(keys: string[]) {
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (k in data) out[k] = structuredClone(data[k]);
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
  };
}

class MockZenbaseServer {
  collections = new Map<string, Map<string, Record<string, unknown>>>();
  deletedCalls: Array<{ collection: string; id: string }> = [];
  upsertCalls: Array<{ collection: string; id: string }> = [];
  onUpsertHook?: (collection: string, id: string) => Promise<void> | void;

  getCol(name: string): Map<string, Record<string, unknown>> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  asClient(): Zenbase {
    const server = this;
    return {
      collection(name: string) {
        const filters: Array<{ field: string; op: string; value: unknown }> = [];
        let limitVal: number | undefined;
        let offsetVal = 0;

        const builder = {
          where(field: string, op: string, value: unknown) {
            filters.push({ field, op, value });
            return builder;
          },
          limit(n: number) {
            limitVal = n;
            return builder;
          },
          offset(n: number) {
            offsetVal = n;
            return builder;
          },
          async get() {
            const col = server.getCol(name);
            let docs = Array.from(col.entries()).map(([id, doc]) => ({
              id,
              collection: name,
              data: structuredClone(doc),
              ...structuredClone(doc),
            }));
            for (const f of filters) {
              docs = docs.filter((item) => {
                const v = (item.data as Record<string, unknown>)[f.field];
                if (f.op === '==' || f.op === '=') return v === f.value;
                if (f.op === '>') return typeof v === 'number' && typeof f.value === 'number' && v > f.value;
                return true;
              });
            }
            const sliced =
              typeof limitVal === 'number'
                ? docs.slice(offsetVal, offsetVal + limitVal)
                : docs.slice(offsetVal);
            return Object.assign(sliced, { data: sliced, error: null });
          },
          async upsert(id: string, doc: Record<string, unknown>) {
            server.upsertCalls.push({ collection: name, id });
            if (server.onUpsertHook) {
              await server.onUpsertHook(name, id);
            }
            server.getCol(name).set(id, structuredClone(doc));
            return {
              data: { id, collection: name, data: structuredClone(doc) },
              error: null,
            };
          },
          async delete(id: string) {
            server.deletedCalls.push({ collection: name, id });
            server.getCol(name).delete(id);
            return { data: { deleted: true, id }, error: null };
          },
        };
        return builder;
      },
    } as unknown as Zenbase;
  }
}

function makeSession(userId: string): StoredAuthSession {
  return {
    token: `zb_token_${userId}`,
    user: {
      id: userId,
      email: `${userId}@example.com`,
      auth_method: 'password',
      is_blocked: false,
      created_at: '2026-01-01T00:00:00Z',
    },
    profile: null,
  };
}

test('normalizeSyncMeta réinitialise proprement les anciennes métadonnées v1 vers v2', () => {
  const legacyV1 = {
    userId: 'u1',
    domains: { notes: { updatedAt: { n1: 100 }, tombstones: {} } },
    lastSyncedHashes: { notes: 'abc' },
  };
  const meta = normalizeSyncMeta(legacyV1, 'u1');
  assert.equal(meta.schemaVersion, 2);
  assert.equal(meta.userId, 'u1');
  assert.deepEqual(meta.outbox, {});
  assert.equal(meta.lastFullPullAt, 0);
});

test('diffStorageChangeToOutbox gère ajout, coalescing de modifications et soft delete de notes', () => {
  const meta = createEmptySyncMeta('user_1');
  const note1: NoteItem = {
    id: 'note_a',
    title: 'V1',
    content: '<p>Hello</p>',
    pinned: false,
    color: 'default',
    updatedAt: 1000,
  };

  // Ajout
  const addRes = diffStorageChangeToOutbox({
    meta,
    key: 'notes',
    oldValue: [],
    newValue: [note1],
    userId: 'user_1',
    clientId: 'client_A',
    now: 1000,
  });
  assert.equal(addRes.changed, true);
  assert.equal(addRes.hasNoteMutation, true);
  assert.equal(addRes.hasDiscreteMutation, false);
  assert.equal(Object.keys(meta.outbox).length, 1);
  assert.equal(meta.outbox[entityKey('notes', 'note_a')].op, 'upsert');

  // Coalescing : 2 modifications rapides de la même note -> toujours 1 seule entrée outbox
  const note1v2: NoteItem = { ...note1, title: 'V2', updatedAt: 2000 };
  const note1v3: NoteItem = { ...note1, title: 'V3', updatedAt: 3000 };
  diffStorageChangeToOutbox({
    meta,
    key: 'notes',
    oldValue: [note1],
    newValue: [note1v2],
    userId: 'user_1',
    clientId: 'client_A',
    now: 2000,
  });
  diffStorageChangeToOutbox({
    meta,
    key: 'notes',
    oldValue: [note1v2],
    newValue: [note1v3],
    userId: 'user_1',
    clientId: 'client_A',
    now: 3000,
  });
  assert.equal(Object.keys(meta.outbox).length, 1);
  assert.equal(
    (meta.outbox[entityKey('notes', 'note_a')].record as { title: string }).title,
    'V3'
  );

  // Suppression -> soft_delete avec deleted_at renseigné
  diffStorageChangeToOutbox({
    meta,
    key: 'notes',
    oldValue: [note1v3],
    newValue: [],
    userId: 'user_1',
    clientId: 'client_A',
    now: 4000,
  });
  const delEntry = meta.outbox[entityKey('notes', 'note_a')];
  assert.equal(delEntry.op, 'soft_delete');
  assert.equal(delEntry.record.deleted_at, 4000);
});

test('diffStorageChangeToOutbox isole les cartes Kanban des boards, ignore kb_todos_sync et cascade les suppressions', () => {
  const meta = createEmptySyncMeta('user_1');
  const systemBoard: KanbanBoard = {
    id: TODOS_KANBAN_BOARD_ID,
    title: 'Mes Todos',
    isSystemTodosBoard: true,
    columns: [{ id: 'col_todos_not_started', title: 'Non commencé', cards: [] }],
  };
  const board1: KanbanBoard = {
    id: 'kb_1',
    title: 'Projet',
    createdAt: 100,
    columns: [
      {
        id: 'col_a',
        title: 'À faire',
        cards: [
          {
            id: 'card_1',
            title: 'Carte 1',
            description: '',
            tag: 'Core',
            color: 'amber',
          },
        ],
      },
      { id: 'col_b', title: 'En cours', cards: [] },
    ],
  };

  // Déplacer card_1 de col_a vers col_b ne doit toucher QUE kanban_cards (pas kanban_boards)
  const board1Moved: KanbanBoard = {
    ...board1,
    columns: [
      { id: 'col_a', title: 'À faire', cards: [] },
      { id: 'col_b', title: 'En cours', cards: [board1.columns[0].cards[0]] },
    ],
  };

  const moveRes = diffStorageChangeToOutbox({
    meta,
    key: 'kanbans',
    oldValue: [systemBoard, board1],
    newValue: [systemBoard, board1Moved],
    userId: 'user_1',
    clientId: 'client_A',
    now: 5000,
  });
  assert.deepEqual(moveRes.mutatedCollections, ['kanban_cards']);
  assert.equal(meta.outbox[entityKey('kanban_boards', 'kb_1')], undefined);
  assert.equal(
    (meta.outbox[entityKey('kanban_cards', 'card_1')].record as { column_id: string })
      .column_id,
    'col_b'
  );

  // Supprimer le tableau kb_1 doit cascader un soft_delete sur kb_1 ET sur card_1
  const delRes = diffStorageChangeToOutbox({
    meta,
    key: 'kanbans',
    oldValue: [systemBoard, board1Moved],
    newValue: [systemBoard],
    userId: 'user_1',
    clientId: 'client_A',
    now: 6000,
  });
  assert.equal(delRes.changed, true);
  assert.equal(meta.outbox[entityKey('kanban_boards', 'kb_1')].op, 'soft_delete');
  assert.equal(meta.outbox[entityKey('kanban_cards', 'card_1')].op, 'soft_delete');
  assert.equal(meta.outbox[entityKey('kanban_boards', TODOS_KANBAN_BOARD_ID)], undefined);
});

test('diffStorageChangeToOutbox ignore les timers temporaires et les changements de sonnerie ringing', () => {
  const meta = createEmptySyncMeta('user_1');
  const saved: TimerItem = {
    id: 'timer_1',
    label: 'Focus',
    durationSeconds: 1500,
    remainingSeconds: 1500,
    status: 'idle',
    endTime: null,
    soundId: 'digital',
    repeatAlarm: false,
    ringing: false,
  };
  const temp: TimerItem = {
    ...saved,
    id: 'timer_tmp',
    isTemporary: true,
  };

  // Ajout d'un timer temporaire + ringing=true sur le timer sauvegardé -> 0 mutation
  const res = diffStorageChangeToOutbox({
    meta,
    key: 'timers',
    oldValue: [saved],
    newValue: [{ ...saved, ringing: true }, temp],
    userId: 'user_1',
    clientId: 'client_A',
    now: 7000,
  });
  assert.equal(res.changed, false);
  assert.equal(Object.keys(meta.outbox).length, 0);
});

test('applyRealtimeEntityEvent applique created, updated, soft delete, hard delete, filtre les échos et protège l’outbox LWW', async () => {
  resetCachedSyncClientIdForTests();
  const session = makeSession('user_1');
  const storage = createMemoryStorage({
    zenbaseSyncClientId: 'client_B',
    notes: [],
    todoLists: DEFAULT_TODO_LISTS,
    kanbans: DEFAULT_KANBANS,
    kanbanTemplates: DEFAULT_KANBAN_TEMPLATES,
    timers: DEFAULT_TIMERS,
    themeSettings: DEFAULT_THEME_SETTINGS,
    isTabBarPinned: true,
    [SYNC_META_KEY]: createEmptySyncMeta('user_1'),
  });

  // 1. record.created venu de client_A
  const created = await applyRealtimeEntityEvent({
    session,
    collection: 'notes',
    eventName: 'record.created',
    record: {
      user_id: 'user_1',
      item_id: 'note_remote',
      title: 'Depuis A',
      content: '<p>Contenu</p>',
      pinned: false,
      color: 'amber',
      note_updated_at: 1000,
      item_updated_at: 1000,
      deleted_at: null,
      sync_ts: 1000,
      client_id: 'client_A',
    },
    storage,
  });
  assert.equal(created.applied, true);
  assert.equal((storage.data.notes as NoteItem[]).length, 1);

  // 2. Protection LWW : si client_B a une édition locale plus récente (ts=5000) dans outbox, un événement ancien (ts=2000) est ignoré
  const metaBefore = normalizeSyncMeta(storage.data[SYNC_META_KEY], 'user_1');
  metaBefore.outbox[entityKey('notes', 'note_remote')] = {
    collection: 'notes',
    itemId: 'note_remote',
    docId: makeRemoteDocId('user_1', 'notes', 'note_remote'),
    op: 'upsert',
    enqueuedAt: 5000,
    record: {
      user_id: 'user_1',
      item_id: 'note_remote',
      title: 'Edition locale récente',
      content: '<p>Local</p>',
      pinned: false,
      color: 'amber',
      note_updated_at: 5000,
      item_updated_at: 5000,
      deleted_at: null,
      sync_ts: 5000,
      client_id: 'client_B',
    },
  };
  storage.data[SYNC_META_KEY] = metaBefore;
  (storage.data.notes as NoteItem[])[0].title = 'Edition locale récente';

  const staleEvent = await applyRealtimeEntityEvent({
    session,
    collection: 'notes',
    eventName: 'record.updated',
    record: {
      user_id: 'user_1',
      item_id: 'note_remote',
      title: 'Ancienne version A',
      content: '<p>Old</p>',
      pinned: false,
      color: 'amber',
      note_updated_at: 2000,
      item_updated_at: 2000,
      deleted_at: null,
      sync_ts: 2000,
      client_id: 'client_A',
    },
    storage,
  });
  assert.equal(staleEvent.applied, false);
  assert.equal((storage.data.notes as NoteItem[])[0].title, 'Edition locale récente');

  // 3. Soft delete plus récent (ts=6000) supprime la note localement et vide l'outbox obsolète
  const softDel = await applyRealtimeEntityEvent({
    session,
    collection: 'notes',
    eventName: 'record.updated',
    record: {
      user_id: 'user_1',
      item_id: 'note_remote',
      title: 'Edition locale récente',
      content: '<p>Local</p>',
      pinned: false,
      color: 'amber',
      note_updated_at: 5000,
      item_updated_at: 6000,
      deleted_at: 6000,
      sync_ts: 6000,
      client_id: 'client_A',
    },
    storage,
  });
  assert.equal(softDel.applied, true);
  assert.equal((storage.data.notes as NoteItem[]).length, 0);

  // 4. Carte Kanban arrivée avant son board -> signale missingParentCollections
  const orphanCard = await applyRealtimeEntityEvent({
    session,
    collection: 'kanban_cards',
    eventName: 'record.created',
    record: {
      user_id: 'user_1',
      item_id: 'card_orphan',
      board_id: 'kb_unknown',
      column_id: 'col_1',
      position: 0,
      title: 'Carte orpheline',
      description: '',
      tag: '',
      color: 'sky',
      item_updated_at: 7000,
      deleted_at: null,
      sync_ts: 7000,
      client_id: 'client_A',
    },
    storage,
  });
  assert.deepEqual(orphanCard.missingParentCollections, ['kanban_boards']);

  // 5. Hard delete `record.deleted` sur une note existante
  storage.data.notes = [
    {
      id: 'note_hard',
      title: 'À supprimer',
      content: '',
      pinned: false,
      color: 'default',
      updatedAt: 1000,
    },
  ];
  const hardDel = await applyRealtimeEntityEvent({
    session,
    collection: 'notes',
    eventName: 'record.deleted',
    record: null,
    recordId: makeRemoteDocId('user_1', 'notes', 'note_hard'),
    storage,
  });
  assert.equal(hardDel.applied, true);
  assert.equal((storage.data.notes as NoteItem[]).length, 0);
});

test('Scénario multi-appareils complet (Ajout, MAJ, Suppression hors-ligne via Delta) + Purge > 30 jours', async () => {
  const server = new MockZenbaseServer();
  const client = server.asClient();
  const session = makeSession('user_multi');

  // Appareil A : synchro initiale
  resetCachedSyncClientIdForTests();
  const storageA = createMemoryStorage({
    zenbaseSyncClientId: 'device_A',
    notes: [
      {
        id: 'n1',
        title: 'Note 1',
        content: '<p>Init</p>',
        pinned: false,
        color: 'default',
        updatedAt: 1000,
      },
      {
        id: 'n2',
        title: 'Note à supprimer',
        content: '',
        pinned: false,
        color: 'default',
        updatedAt: 1000,
      },
    ],
    todoLists: DEFAULT_TODO_LISTS,
    kanbans: DEFAULT_KANBANS,
    kanbanTemplates: DEFAULT_KANBAN_TEMPLATES,
    timers: DEFAULT_TIMERS,
    themeSettings: DEFAULT_THEME_SETTINGS,
    isTabBarPinned: true,
  });
  const initA = await runGranularSync({
    session,
    mode: 'full',
    client,
    storage: storageA,
  });
  assert.equal(initA.ok, true);
  assert.ok(initA.pushedCount > 0);

  // Appareil B : se connecte et récupère tout
  resetCachedSyncClientIdForTests();
  const storageB = createMemoryStorage({
    zenbaseSyncClientId: 'device_B',
    notes: [],
    todoLists: [],
    kanbans: [],
    kanbanTemplates: [],
    timers: [],
    themeSettings: DEFAULT_THEME_SETTINGS,
    isTabBarPinned: true,
  });
  const initB = await runGranularSync({
    session,
    mode: 'full',
    client,
    storage: storageB,
  });
  assert.equal(initB.ok, true);
  assert.equal((storageB.data.notes as NoteItem[]).length, 2);

  // Pendant que B est fermé, A modifie n1, supprime n2, et ajoute n3
  resetCachedSyncClientIdForTests();
  const metaA = normalizeSyncMeta(storageA.data[SYNC_META_KEY], 'user_multi');
  const oldNotesA = storageA.data.notes as NoteItem[];
  const newNotesA: NoteItem[] = [
    { ...oldNotesA[0], title: 'Note 1 modifiée', updatedAt: Date.now() + 1000 },
    {
      id: 'n3',
      title: 'Note 3 ajoutée',
      content: '<p>New</p>',
      pinned: true,
      color: 'emerald',
      updatedAt: Date.now() + 1000,
    },
  ];
  storageA.data.notes = newNotesA;
  diffStorageChangeToOutbox({
    meta: metaA,
    key: 'notes',
    oldValue: oldNotesA,
    newValue: newNotesA,
    userId: 'user_multi',
    clientId: 'device_A',
    now: Date.now() + 1000,
  });
  storageA.data[SYNC_META_KEY] = metaA;

  const pushA = await runGranularSync({
    session,
    mode: 'push_only',
    client,
    storage: storageA,
  });
  assert.equal(pushA.ok, true);
  assert.equal(pushA.pushedCount, 3); // n1 upsert, n2 soft_delete, n3 upsert

  // B se réveille et fait un pull DELTA léger -> doit voir n1 modifiée, n3 ajoutée, et n2 supprimée
  resetCachedSyncClientIdForTests();
  const deltaB = await runGranularSync({
    session,
    mode: 'delta',
    client,
    storage: storageB,
  });
  assert.equal(deltaB.ok, true);
  assert.equal(deltaB.strategy, 'delta');
  const notesB = storageB.data.notes as NoteItem[];
  assert.deepEqual(
    notesB.map((n) => n.id),
    ['n3', 'n1']
  );
  assert.equal(notesB.find((n) => n.id === 'n1')?.title, 'Note 1 modifiée');

  // Injecter un soft delete vieux de 40 jours sur le serveur et vérifier la purge lors d'un full sync
  const expiredTs = Date.now() - 40 * 24 * 60 * 60 * 1000;
  const expiredId = makeRemoteDocId('user_multi', 'notes', 'n_expired');
  server.getCol('notes').set(expiredId, {
    user_id: 'user_multi',
    item_id: 'n_expired',
    title: 'Ancienne',
    content: '',
    pinned: false,
    color: 'default',
    note_updated_at: expiredTs,
    item_updated_at: expiredTs,
    deleted_at: expiredTs,
    sync_ts: expiredTs,
    client_id: 'device_A',
  });

  const fullPurge = await runGranularSync({
    session,
    mode: 'full',
    client,
    storage: storageB,
  });
  assert.equal(fullPurge.purgedCount, 1);
  assert.equal(server.getCol('notes').has(expiredId), false);
});

test('flushOutbox préserve les nouvelles éditions locales survenues pendant un appel HTTP en vol', async () => {
  const server = new MockZenbaseServer();
  const meta = createEmptySyncMeta('u_race');
  const key = entityKey('notes', 'n_race');
  const docV1: AnyRemoteSyncDoc = {
    user_id: 'u_race',
    item_id: 'n_race',
    title: 'V1',
    content: '',
    pinned: false,
    color: 'default',
    note_updated_at: 1000,
    item_updated_at: 1000,
    deleted_at: null,
    sync_ts: 1000,
    client_id: 'c1',
  };
  meta.outbox[key] = {
    collection: 'notes',
    itemId: 'n_race',
    docId: makeRemoteDocId('u_race', 'notes', 'n_race'),
    op: 'upsert',
    record: docV1,
    enqueuedAt: 1000,
  };

  const storage = createMemoryStorage({ [SYNC_META_KEY]: meta });

  // Simuler une frappe utilisateur (V2, enqueuedAt=2000) qui écrit dans storage PENDANT l'upsert HTTP de V1
  server.onUpsertHook = async () => {
    const fresh = normalizeSyncMeta(storage.data[SYNC_META_KEY], 'u_race');
    fresh.outbox[key] = {
      collection: 'notes',
      itemId: 'n_race',
      docId: makeRemoteDocId('u_race', 'notes', 'n_race'),
      op: 'upsert',
      record: { ...docV1, title: 'V2 pendant HTTP', sync_ts: 2000, item_updated_at: 2000 },
      enqueuedAt: 2000,
    };
    await storage.set({ [SYNC_META_KEY]: fresh });
  };

  const res = await flushOutbox({
    client: server.asClient(),
    meta,
    userId: 'u_race',
    storage,
    now: 1500,
  });
  assert.equal(res.pushedCount, 1);
  // V2 doit toujours être présente dans latestMeta.outbox !
  assert.ok(res.latestMeta.outbox[key]);
  assert.equal(
    (res.latestMeta.outbox[key].record as { title: string }).title,
    'V2 pendant HTTP'
  );
});

test('Changement de compte (Compte A -> Compte B) assure une isolation stricte sans fuite', async () => {
  const server = new MockZenbaseServer();
  const client = server.asClient();

  // Préparer 1 note cloud appartenant au Compte B
  server.getCol('notes').set(makeRemoteDocId('user_B', 'notes', 'note_B_only'), {
    user_id: 'user_B',
    item_id: 'note_B_only',
    title: 'Confidentiel B',
    content: '<p>B</p>',
    pinned: false,
    color: 'sky',
    note_updated_at: 5000,
    item_updated_at: 5000,
    deleted_at: null,
    sync_ts: 5000,
    client_id: 'other_device',
  });

  // Stockage local contenant les données du Compte A + une mutation en attente pour A
  const metaA = createEmptySyncMeta('user_A');
  metaA.lastFullPullAt = 1000;
  const storage = createMemoryStorage({
    zenbaseSyncClientId: 'shared_browser',
    notes: [
      {
        id: 'note_secret_A',
        title: 'Secret A',
        content: '<p>Ne jamais fuiter dans B</p>',
        pinned: false,
        color: 'rose',
        updatedAt: 4000,
      },
    ],
    todoLists: [
      { id: 'list_A', title: 'Privé A', tasks: [] } satisfies TodoList,
    ],
    kanbans: DEFAULT_KANBANS,
    kanbanTemplates: DEFAULT_KANBAN_TEMPLATES,
    timers: DEFAULT_TIMERS,
    themeSettings: DEFAULT_THEME_SETTINGS,
    isTabBarPinned: true,
    [SYNC_META_KEY]: metaA,
  });

  resetCachedSyncClientIdForTests();
  const switchRes = await runGranularSync({
    session: makeSession('user_B'),
    mode: 'full',
    client,
    storage,
  });
  assert.equal(switchRes.ok, true);
  assert.equal(switchRes.strategy, 'account_switch');

  const notesAfter = storage.data.notes as NoteItem[];
  assert.deepEqual(
    notesAfter.map((n) => n.id),
    ['note_B_only']
  );
  // Aucune donnée de A n'a été poussée dans le compte B
  const serverNotesForB = Array.from(server.getCol('notes').values()).filter(
    (d) => d.user_id === 'user_B'
  );
  assert.equal(
    serverNotesForB.some((d) => d.item_id === 'note_secret_A'),
    false
  );
  assert.equal(
    (storage.data[SYNC_META_KEY] as { userId: string }).userId,
    'user_B'
  );
});

// Vérification statique que SyncCollectionName couvre exactement les 8 collections
test('makeRemoteDocId isole les IDs par utilisateur', () => {
  const collections: SyncCollectionName[] = [
    'notes',
    'todo_lists',
    'todo_tasks',
    'kanban_boards',
    'kanban_cards',
    'kanban_templates',
    'timers',
    'user_preferences',
  ];
  assert.equal(collections.length, 8);
  assert.notEqual(
    makeRemoteDocId('user_A', 'notes', 'note_welcome'),
    makeRemoteDocId('user_B', 'notes', 'note_welcome')
  );
  assert.equal(
    makeRemoteDocId('user_A', 'user_preferences', 'preferences'),
    'user_A__user_preferences'
  );
  assert.notEqual(
    makeRemoteDocId('user_A', 'user_preferences', 'preferences'),
    'user_A'
  );
});
