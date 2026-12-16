import AsyncStorage from '@react-native-async-storage/async-storage';
import { uploadReferencePhoto } from './googleDrive';
import {
  deleteRow,
  fetchAllRows,
  hydrateSupabaseConfig,
  isSupabaseConfigured,
  upsertMany,
  upsertRow,
} from './supabaseClient';

/**
 * Local-first storage repository.
 * All data lives in AsyncStorage so the app is fully functional offline.
 * When Supabase credentials are configured (via app.json `extra`), the same
 * records are pushed to the cloud and conflicts resolve by `updated_at`.
 */

export interface SyncState {
  pending: number;
  lastSyncAt: string | null;
}

let listeners: Array<(s: SyncState) => void> = [];

export function onSyncStateChange(fn: (s: SyncState) => void): () => void {
  listeners.push(fn);
  return () => {
    listeners = listeners.filter((l) => l !== fn);
  };
}

async function emit(state: SyncState): Promise<void> {
  listeners.forEach((l) => l(state));
}

export async function getSyncState(): Promise<SyncState> {
  try {
    const queue = await AsyncStorage.getItem('cd_sync_queue');
    const last = await AsyncStorage.getItem('cd_sync_last');
    return {
      pending: queue ? (JSON.parse(queue) as string[]).length : 0,
      lastSyncAt: last,
    };
  } catch {
    return { pending: 0, lastSyncAt: null };
  }
}

/** Queue a record for cloud sync (no-op queue if cloud not configured). */
export async function queueForSync(table: string, id: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem('cd_sync_queue');
    const queue: string[] = raw ? JSON.parse(raw) : [];
    const entry = `${table}:${id}`;
    if (!queue.includes(entry)) queue.push(entry);
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify(queue));
    await emit(await getSyncState());
  } catch {
    // offline queue failure should never break the app
  }
}

/** Queue many records with one AsyncStorage read/write instead of one round-trip per row. */
export async function queueManyForSync(table: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    const raw = await AsyncStorage.getItem('cd_sync_queue');
    const queue: string[] = raw ? JSON.parse(raw) : [];
    const entries = ids.map((id) => `${table}:${id}`);
    const seen = new Set(queue);
    for (const entry of entries) {
      if (!seen.has(entry)) {
        queue.push(entry);
        seen.add(entry);
      }
    }
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify(queue));
    await emit(await getSyncState());
  } catch {
    // Keep the local save successful even if offline queueing fails.
  }
}

/** Persist deletes separately so pull-first sync cannot turn a tombstone into an upsert. */
export async function queueDeleteForSync(table: string, id: string): Promise<void> {
  try {
    const entry = `${table}:${id}`;
    const rawDeletes = await AsyncStorage.getItem('cd_sync_deletes');
    const deletes: string[] = rawDeletes ? JSON.parse(rawDeletes) : [];
    if (!deletes.includes(entry)) deletes.push(entry);
    await AsyncStorage.setItem('cd_sync_deletes', JSON.stringify(deletes));
    const rawQueue = await AsyncStorage.getItem('cd_sync_queue');
    const queue: string[] = rawQueue ? JSON.parse(rawQueue) : [];
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify(queue.filter((item) => item !== entry)));
    await emit(await getSyncState());
  } catch {
    // Keep deletion local even when cloud queueing is temporarily unavailable.
  }
}

/**
 * Attempt to sync queued records with Supabase.
 * Returns true when everything is synced (or nothing to sync).
 */
export async function syncWithSupabase(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem('cd_sync_queue');
    const queue: string[] = raw ? JSON.parse(raw) : [];
    if (queue.length === 0) {
      await AsyncStorage.setItem('cd_sync_last', new Date().toISOString());
      await emit(await getSyncState());
      return true;
    }
    if (!isSupabaseConfigured()) return false; // stay queued until credentials are set
    // Process explicit delete tombstones before ordinary upserts.
    const rawDeletes = await AsyncStorage.getItem('cd_sync_deletes');
    const deletes: string[] = rawDeletes ? JSON.parse(rawDeletes) : [];
    const remainingDeletes: string[] = [];
    for (const entry of deletes) {
      const [table, id] = entry.split(':');
      const res = await deleteRow(table, id);
      if (!res.ok) remainingDeletes.push(entry);
    }
    await AsyncStorage.setItem('cd_sync_deletes', JSON.stringify(remainingDeletes));

    const remaining: string[] = [];
    for (const entry of queue) {
      const [table, id] = entry.split(':');
      const payload = await AsyncStorage.getItem(`cd_${table}_${id}`);
      // A missing per-record payload is a delete tombstone. Propagate the
      // deletion to cloud; keep it queued if the request fails/offline.
      if (!payload) {
        const res = await deleteRow(table, id);
        if (!res.ok) remaining.push(entry);
        continue;
      }
      try {
        const record = JSON.parse(payload) as Record<string, unknown>;
        const cloudRecord = await prepareCloudRecord(table, record);
        const res = await upsertRow(table, cloudRecord);
        if (!res.ok) remaining.push(entry);
      } catch {
        // A Drive upload can be temporarily unavailable. Keep this quotation
        // queued, but continue syncing unrelated customers and business records.
        remaining.push(entry);
      }
    }
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify(remaining));
    await AsyncStorage.setItem('cd_sync_last', new Date().toISOString());
    await emit(await getSyncState());
    return remaining.length === 0;
  } catch {
    return false;
  }
}

/**
 * Multi-device policy: Admin 1, Admin 2 and Staff share the same business data.
 * Authentication remains device-local; operational records below sync through
 * the shared Supabase workspace. Role permissions are enforced separately.
 */
/** Local store ⇄ cloud table mapping (customers first: quotations reference them). */
const SYNC_TARGETS: { table: string; store: string }[] = [
  { table: 'customers', store: 'cd_customers' },
  { table: 'quotations', store: 'cd_quotations' },
  { table: 'measurements', store: 'cd_measurements' },
  { table: 'accessories', store: 'cd_accessories' },
  { table: 'payments', store: 'cd_payments' },
  { table: 'expenses', store: 'cd_expenses' },
  { table: 'rate_library', store: 'cd_rate_library' },
  { table: 'service_bills', store: 'cd_service_bills' },
  { table: 'bills', store: 'cd_bills' },
];

/** Drop undefined / non-finite values so PostgREST never rejects a payload. */
function cleanRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Postgres ON CONFLICT cannot update the same target row twice in one INSERT.
 * Local-first stores can contain duplicate copies of a measurement id after
 * repeated saves/restores. Keep one row per primary key before bulk upsert.
 * When duplicates exist, prefer the row with the newest available timestamp;
 * otherwise keep the last copy (the most recently appended local version).
 */
function dedupeRowsById(rows: Record<string, unknown>[]): {
  rows: Record<string, unknown>[];
  removed: number;
} {
  const byId = new Map<string, Record<string, unknown>>();
  const withoutId: Record<string, unknown>[] = [];
  for (const row of rows) {
    const id = String(row.id ?? '').trim();
    if (!id) {
      withoutId.push(row);
      continue;
    }
    const previous = byId.get(id);
    if (!previous) {
      byId.set(id, row);
      continue;
    }
    const previousStamp = String(previous.updated_at ?? previous.created_at ?? '');
    const nextStamp = String(row.updated_at ?? row.created_at ?? '');
    if (!previousStamp || !nextStamp || nextStamp >= previousStamp) {
      byId.set(id, row);
    }
  }
  const result = [...byId.values(), ...withoutId];
  return { rows: result, removed: rows.length - result.length };
}

/** Upload quotation photos before cloud sync, retain their local Base64 copies,
 * and send only small Drive metadata to Supabase.
 */
async function prepareCloudRecord(table: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (table !== 'quotations' || !Array.isArray(input.reference_photos)) return input;
  let changed = false;
  const photos = [];
  for (const raw of input.reference_photos as Array<Record<string, unknown>>) {
    const photo = { ...raw };
    if (!photo.drive_file_id && typeof photo.data_uri === 'string' && photo.data_uri.startsWith('data:')) {
      const uploaded = await uploadReferencePhoto(String(input.id ?? 'quotation'), String(photo.id ?? 'photo'), photo.data_uri);
      photo.drive_file_id = uploaded.drive_file_id;
      photo.mime_type = uploaded.mime_type;
      changed = true;
    }
    photos.push(photo);
  }
  if (changed) {
    const updated = { ...input, reference_photos: photos };
    const rows = await readStore('cd_quotations');
    const index = rows.findIndex((row) => String(row.id ?? '') === String(input.id ?? ''));
    if (index >= 0) {
      rows[index] = updated;
      await AsyncStorage.setItem('cd_quotations', JSON.stringify(rows));
    }
    if (input.id) await AsyncStorage.setItem(`cd_quotations_${String(input.id)}`, JSON.stringify(updated));
    input = updated;
  }
  const cloudPhotos = photos.map(({ data_uri: _localData, ...metadata }) => metadata);
  return { ...input, reference_photos: cloudPhotos };
}

async function readStore(store: string): Promise<Record<string, unknown>[]> {
  try {
    const raw = await AsyncStorage.getItem(store);
    const rows = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  } catch {
    return [];
  }
}

/**
 * Manual "Push Local → Cloud": upserts every local record and the settings blob.
 * Customers go first so quotations keep valid foreign keys. Batched 100 rows/request.
 */
export async function pushToSupabase(): Promise<{ ok: boolean; detail: string }> {
  await hydrateSupabaseConfig();
  if (!isSupabaseConfigured()) return { ok: false, detail: 'Add your Supabase URL and anon key first.' };
  const lines: string[] = [];
  let failed = 0;

  for (const { table, store } of SYNC_TARGETS) {
    const rawRows = await readStore(store);
    const storedRows: Record<string, unknown>[] = [];
    for (const row of rawRows) {
      try {
        storedRows.push(cleanRow(await prepareCloudRecord(table, row)));
      } catch (error) {
        failed += 1;
        lines.push(`${table}: photo upload pending — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Measurements may have duplicate ids in older local stores. Remove only
    // duplicate copies of the same primary key; never discard distinct records.
    const deduped = table === 'measurements'
      ? dedupeRowsById(storedRows)
      : { rows: storedRows, removed: 0 };
    const rows = deduped.rows;
    if (rows.length === 0) {
      lines.push(`${table}: nothing local`);
      continue;
    }
    if (deduped.removed > 0) {
      lines.push(`${table}: removed ${deduped.removed} duplicate local IDs before upload`);
    }
    let sent = 0;
    for (let i = 0; i < rows.length; i += 100) {
      const res = await upsertMany(table, rows.slice(i, i + 100));
      if (!res.ok) {
        failed += 1;
        lines.push(`${table}: FAILED — ${res.error ?? 'unknown error'}`);
        break;
      }
      sent += Math.min(100, rows.length - i);
    }
    if (sent > 0) lines.push(`${table}: pushed ${sent}`);
  }

  // Business profile + template ride along as one app_settings row.
  try {
    const settingsRaw = await AsyncStorage.getItem('cd_app_settings');
    if (settingsRaw) {
      const res = await upsertRow('app_settings', { key: 'app_settings', value: JSON.parse(settingsRaw) });
      lines.push(res.ok ? 'app_settings: pushed' : `app_settings: skipped (${res.error ?? 'error'})`);
    }
  } catch {
    /* best-effort only — never fail the whole push for settings */
  }

  if (failed === 0) {
    await AsyncStorage.setItem('cd_sync_last', new Date().toISOString());
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify([]));
  } else {
    // Keep the queue intact when any table fails. Clearing it here would mark
    // unsent offline edits as synced and they could be lost on the next pull.
    lines.push('Sync queue kept for retry because one or more uploads failed.');
  }
  await emit(await getSyncState());
  return { ok: failed === 0, detail: lines.join('\n') };
}

/**
 * Manual "Pull Cloud → Local": merges cloud rows into this device by id
 * (cloud values win per field) and refreshes the per-record keys used by the queue.
 */
export async function pullFromSupabase(): Promise<{ ok: boolean; detail: string }> {
  await hydrateSupabaseConfig();
  if (!isSupabaseConfigured()) return { ok: false, detail: 'Add your Supabase URL and anon key first.' };
  const lines: string[] = [];
  let failed = 0;
  const rawDeletes = await AsyncStorage.getItem('cd_sync_deletes');
  const pendingDeletes: string[] = rawDeletes ? JSON.parse(rawDeletes) : [];
  const deletedIds = new Set(pendingDeletes);

  for (const { table, store } of SYNC_TARGETS) {
    const res = await fetchAllRows<Record<string, unknown>>(table);
    if (!res.ok) {
      failed += 1;
      lines.push(`${table}: FAILED — ${res.error ?? 'unknown error'}`);
      continue;
    }
    const local = await readStore(store);
    const rawQueue = await AsyncStorage.getItem('cd_sync_queue');
    const pendingUpserts = new Set<string>(rawQueue ? JSON.parse(rawQueue) : []);
    const cloudIds = new Set(res.rows.map((row) => String(row.id ?? '')).filter(Boolean));
    const byId = new Map<string, Record<string, unknown>>();
    // Cloud is authoritative for quotations: remove local rows deleted by another device,
    // but retain local-only rows that are still waiting to be uploaded.
    if (table === 'quotations') {
      for (const row of local) {
        const id = String(row.id ?? '');
        if (id && !cloudIds.has(id) && pendingUpserts.has(`${table}:${id}`)) {
          byId.set(id, row);
        }
      }
    }
    for (const r of local) {
      if (r.id !== undefined) byId.set(String(r.id), r);
    }
    let merged = 0;
    for (const cloudRow of res.rows) {
      const id = String(cloudRow.id ?? '');
      if (!id || deletedIds.has(`${table}:${id}`)) continue;
      const localRow = byId.get(id);
      const cloudClean = cleanRow(cloudRow);
      // Conflict protection: when both devices edited the same record,
      // keep the row with the newest updated_at (fallback created_at/date).
      const localStamp = String(localRow?.updated_at ?? localRow?.created_at ?? localRow?.date ?? '');
      const cloudStamp = String(cloudClean.updated_at ?? cloudClean.created_at ?? cloudClean.date ?? '');
      if (!localRow || !localStamp || !cloudStamp || cloudStamp >= localStamp) {
        const mergedRow = { ...(localRow ?? {}), ...cloudClean };
        if (table === 'quotations' && Array.isArray(cloudClean.reference_photos)) {
          const localPhotos = Array.isArray(localRow?.reference_photos)
            ? localRow.reference_photos as Array<Record<string, unknown>>
            : [];
          const cloudPhotos = cloudClean.reference_photos as Array<Record<string, unknown>>;
          const photoById = new Map<string, Record<string, unknown>>();
          for (const photo of localPhotos) if (photo.id) photoById.set(String(photo.id), photo);
          for (const photo of cloudPhotos) {
            const previous = photoById.get(String(photo.id ?? ''));
            photoById.set(String(photo.id ?? ''), { ...(previous ?? {}), ...photo });
          }
          mergedRow.reference_photos = Array.from(photoById.values());
        }
        byId.set(id, mergedRow);
        merged += 1;
      }
    }
    const rows = Array.from(byId.values());
    await AsyncStorage.setItem(store, JSON.stringify(rows));
    for (const r of rows) {
      if (r.id !== undefined) await AsyncStorage.setItem(`cd_${table}_${String(r.id)}`, JSON.stringify(r));
    }
    lines.push(`${table}: ${merged} merged · ${rows.length} on device`);
  }

  await AsyncStorage.setItem('cd_sync_last', new Date().toISOString());
  await emit(await getSyncState());
  return { ok: failed === 0, detail: lines.join('\n') };
}


let autoSyncRunning = false;
/** Two-device background sync.
 * Pull first so the newest cloud timestamp wins before queued local records are sent.
 * Pull refreshes each per-record cache key, so a stale queued edit cannot overwrite a
 * newer version that another device already uploaded. New local-only rows stay queued
 * and are uploaded immediately afterwards.
 */
export async function autoSyncTwoDevices(): Promise<boolean> {
  if (autoSyncRunning) return false;
  autoSyncRunning = true;
  try {
    await hydrateSupabaseConfig();
    if (!isSupabaseConfigured()) return false;
    // Gradually migrate legacy quotation photos: only records with a local photo
    // but no Drive ID are queued. Their Base64 stays local until Drive confirms upload.
    const localQuotations = await readStore('cd_quotations');
    const rawQueue = await AsyncStorage.getItem('cd_sync_queue');
    const queue: string[] = rawQueue ? JSON.parse(rawQueue) : [];
    const queued = new Set(queue);
    for (const quotation of localQuotations) {
      const photos = Array.isArray(quotation.reference_photos)
        ? quotation.reference_photos as Array<Record<string, unknown>>
        : [];
      if (photos.some((photo) => !photo.drive_file_id && typeof photo.data_uri === 'string' && photo.data_uri.startsWith('data:'))) {
        const entry = `quotations:${String(quotation.id ?? '')}`;
        if (quotation.id && !queued.has(entry)) {
          queue.push(entry);
          queued.add(entry);
        }
      }
    }
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify(queue));
    // Migrate legacy missing-payload delete entries before pull can repopulate their cache.
    const keepQueue: string[] = [];
    const rawDeletes = await AsyncStorage.getItem('cd_sync_deletes');
    const deletes: string[] = rawDeletes ? JSON.parse(rawDeletes) : [];
    for (const entry of queue) {
      const [table, id] = entry.split(':');
      const payload = await AsyncStorage.getItem(`cd_${table}_${id}`);
      if (!payload) {
        if (!deletes.includes(entry)) deletes.push(entry);
      } else {
        keepQueue.push(entry);
      }
    }
    await AsyncStorage.setItem('cd_sync_queue', JSON.stringify(keepQueue));
    await AsyncStorage.setItem('cd_sync_deletes', JSON.stringify(deletes));
    const pulled = await pullFromSupabase();
    if (!pulled.ok) return false;
    return await syncWithSupabase();
  } catch {
    return false;
  } finally {
    autoSyncRunning = false;
  }
}

export function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export async function loadAll<T>(storeKey: string): Promise<T[]> {
  try {
    const raw = await AsyncStorage.getItem(storeKey);
    return raw ? (JSON.parse(raw) as T[]) : [];
  } catch {
    return [];
  }
}

export async function saveAll<T>(storeKey: string, rows: T[]): Promise<void> {
  await AsyncStorage.setItem(storeKey, JSON.stringify(rows));
}
