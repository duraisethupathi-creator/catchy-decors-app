import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SQLite from 'expo-sqlite';
import * as Crypto from 'expo-crypto';

/**
 * Non-destructive Phase 1 migration.
 *
 * AsyncStorage remains the live source of truth in this phase. This module
 * takes a verified SQLite shadow snapshot of every app-owned cd_* key. It
 * deliberately does not delete, rewrite, or redirect any existing data.
 * A later phase can switch repositories only after all direct AsyncStorage
 * consumers have been moved behind the repository adapter.
 */
const DATABASE_NAME = 'catchy-decors.db';
const MIGRATION_KEY = 'cd_sqlite_shadow_migration_v1';
const TABLE_NAME = 'app_kv';

export interface SqliteMigrationResult {
  status: 'already-migrated' | 'migrated' | 'empty';
  copiedKeys: number;
  verifiedKeys: number;
  checksum: string;
}

async function digest(value: string): Promise<string> {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value);
}

export async function prepareSqliteShadowCopy(): Promise<SqliteMigrationResult> {
  const database = await SQLite.openDatabaseAsync(DATABASE_NAME);
  await database.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      copied_at TEXT NOT NULL
    );
  `);

  const marker = await AsyncStorage.getItem(MIGRATION_KEY);
  if (marker) {
    const saved = JSON.parse(marker) as SqliteMigrationResult;
    const rows = await database.getAllAsync<{ key: string; value: string }>(
      `SELECT key, value FROM ${TABLE_NAME} ORDER BY key`
    );
    if (rows.length === saved.verifiedKeys) {
      return { ...saved, status: 'already-migrated' };
    }
    // Do not trust a stale marker if the SQLite copy is incomplete. Re-copy
    // from the untouched AsyncStorage source and verify it again below.
  }

  const allKeys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith('cd_')).sort();
  if (allKeys.length === 0) {
    const empty: SqliteMigrationResult = {
      status: 'empty', copiedKeys: 0, verifiedKeys: 0, checksum: await digest(''),
    };
    await AsyncStorage.setItem(MIGRATION_KEY, JSON.stringify(empty));
    return empty;
  }

  const pairs = await AsyncStorage.multiGet(allKeys);
  const snapshot = pairs
    .filter((pair): pair is [string, string] => pair[1] !== null)
    .sort((a, b) => a[0].localeCompare(b[0]));
  const sourceChecksum = await digest(snapshot.map(([key, value]) => `${key.length}:${key}${value.length}:${value}`).join(''));

  await database.withTransactionAsync(async () => {
    for (const [key, value] of snapshot) {
      await database.runAsync(
        `INSERT INTO ${TABLE_NAME} (key, value, copied_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, copied_at = excluded.copied_at`,
        key,
        value,
        new Date().toISOString()
      );
    }
  });

  // Read the table once and filter in JS. This avoids SQLite's bound-parameter
  // ceiling on devices with a large number of app-owned keys.
  const allVerified = await database.getAllAsync<{ key: string; value: string }>(
    `SELECT key, value FROM ${TABLE_NAME} ORDER BY key`
  );
  const expectedKeys = new Set(snapshot.map(([key]) => key));
  const verified = allVerified.filter((row) => expectedKeys.has(row.key));
  const verifiedChecksum = await digest(verified.map(({ key, value }) => `${key.length}:${key}${value.length}:${value}`).join(''));
  if (verified.length !== snapshot.length || verifiedChecksum !== sourceChecksum) {
    throw new Error(
      `SQLite migration verification failed: source ${snapshot.length} keys, verified ${verified.length} keys. Original AsyncStorage data was left untouched.`
    );
  }

  const result: SqliteMigrationResult = {
    status: 'migrated',
    copiedKeys: snapshot.length,
    verifiedKeys: verified.length,
    checksum: verifiedChecksum,
  };
  // Write the completion marker only after count + checksum verification.
  await AsyncStorage.setItem(MIGRATION_KEY, JSON.stringify(result));
  return result;
}
