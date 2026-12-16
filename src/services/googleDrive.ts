import { BACKUP_FILE_NAME } from '../constants/version';
import type { BackupPayload } from '../types/settings';
import { requireAccessToken } from './googleAuth';
import * as FileSystem from 'expo-file-system';

/**
 * Storage note: quotation reference photos use the private appDataFolder so
 * Supabase row/storage quotas are not consumed by image binaries.
 * Google Drive REST v3 client for the private app-data folder (scope drive.appdata).
 * Files here are invisible in the user's Drive UI and can only be touched by this app.
 */

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

export interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
  size?: string;
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await requireAccessToken();
  return { Authorization: `Bearer ${token}` };
}

/** List our backup files inside appDataFolder (newest first). */
export async function listBackups(): Promise<DriveFile[]> {
  const headers = await authHeaders();
  const q = encodeURIComponent(`name = '${BACKUP_FILE_NAME}' and trashed = false`);
  const url = `${DRIVE}?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime,size)&orderBy=modifiedTime desc`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`Drive list failed (HTTP ${res.status})`);
  const j = (await res.json()) as { files?: DriveFile[] };
  return j.files ?? [];
}

/** Create the backup file in appDataFolder. */
async function createFile(payload: BackupPayload): Promise<DriveFile> {
  const headers = await authHeaders();
  const metadata = { name: BACKUP_FILE_NAME, parents: ['appDataFolder'] };
  const boundary = 'catchydecors-backup-boundary';
  const body =
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(payload)}\r\n` +
    `--${boundary}--`;

  const res = await fetch(`${UPLOAD}?uploadType=multipart&fields=id,name,modifiedTime,size`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Drive upload failed (HTTP ${res.status})`);
  return (await res.json()) as DriveFile;
}

/** Overwrite an existing backup file's content. */
async function updateFile(fileId: string, payload: BackupPayload): Promise<DriveFile> {
  const headers = await authHeaders();
  const res = await fetch(`${UPLOAD}/${fileId}?uploadType=media&fields=id,name,modifiedTime,size`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Drive update failed (HTTP ${res.status})`);
  return (await res.json()) as DriveFile;
}

/** Upload a backup, replacing the existing one when present. Returns the Drive file. */
export async function uploadBackup(payload: BackupPayload): Promise<{ file: DriveFile; created: boolean }> {
  const existing = await listBackups();
  if (existing.length > 0) {
    const file = await updateFile(existing[0].id, payload);
    return { file, created: false };
  }
  const file = await createFile(payload);
  return { file, created: true };
}

/** Download and parse the newest backup from appDataFolder. */
export async function downloadBackup(): Promise<{ payload: BackupPayload; file: DriveFile }> {
  const files = await listBackups();
  if (files.length === 0) throw new Error('No backup found in Google Drive for this account');
  const target = files[0];
  const headers = await authHeaders();
  const res = await fetch(`${DRIVE}/${target.id}?alt=media`, { headers });
  if (!res.ok) throw new Error(`Drive download failed (HTTP ${res.status})`);
  const payload = (await res.json()) as BackupPayload;
  return { payload, file: target };
}

/** Metadata of the most recent backup, for the settings screen. */
export async function getLatestBackupInfo(): Promise<DriveFile | null> {
  try {
    const files = await listBackups();
    return files[0] ?? null;
  } catch {
    return null;
  }
}

/** Quick reachability probe used by the "Test connection" button. */
export async function testDriveAccess(): Promise<{ ok: boolean; message: string }> {
  try {
    const files = await listBackups();
    return { ok: true, message: `Connected. ${files.length} backup file(s) found.` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Upload a quotation reference photo into the private appDataFolder.
 * The deterministic filename makes retries update the same Drive file rather
 * than creating a new copy. The local Base64 remains untouched for offline use.
 */
export async function uploadReferencePhoto(
  quotationId: string,
  photoId: string,
  dataUri: string
): Promise<{ drive_file_id: string; mime_type: string }> {
  const match = dataUri.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) throw new Error('Reference photo is not a valid Base64 data URI');
  const mimeType = match[1] || 'image/jpeg';
  const base64 = match[2];
  const token = await requireAccessToken();
  const name = `quotation_${quotationId}_photo_${photoId}`;
  const q = encodeURIComponent(`name = '${name}' and trashed = false`);
  const listRes = await fetch(`${DRIVE}?spaces=appDataFolder&q=${q}&fields=files(id,name)&pageSize=10`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!listRes.ok) throw new Error(`Drive photo lookup failed (HTTP ${listRes.status})`);
  const list = (await listRes.json()) as { files?: Array<{id:string}> };
  let fileId = list.files?.[0]?.id;
  if (!fileId) {
    const createRes = await fetch(`${DRIVE}?fields=id,name`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parents: ['appDataFolder'], mimeType }),
    });
    if (!createRes.ok) throw new Error(`Drive photo create failed (HTTP ${createRes.status})`);
    const created = (await createRes.json()) as { id?: string };
    if (!created.id) throw new Error('Drive did not return a photo file ID');
    fileId = created.id;
  }
  const localUri = `${FileSystem.cacheDirectory}cd_ref_${photoId.replace(/[^a-zA-Z0-9_-]/g, '_')}.jpg`;
  await FileSystem.writeAsStringAsync(localUri, base64, { encoding: FileSystem.EncodingType.Base64 });
  const upload = await FileSystem.uploadAsync(`${UPLOAD}/${fileId}?uploadType=media`, localUri, {
    httpMethod: 'PATCH',
    uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': mimeType },
  });
  if (upload.status < 200 || upload.status >= 300) {
    throw new Error(`Drive photo upload failed (HTTP ${upload.status})`);
  }
  return { drive_file_id: fileId, mime_type: mimeType };
}

/** Download a private Drive photo to the device cache and return a data URI.
 * Cached local Base64 is still retained by the quotation for offline/backup safety.
 */
export async function downloadReferencePhoto(
  fileId: string,
  mimeType = 'image/jpeg'
): Promise<string> {
  // Use the Expo SDK 52-compatible package entry already imported above.
  const token = await requireAccessToken();
  const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const localUri = `${FileSystem.cacheDirectory}cd_drive_ref_${safeId}`;
  const info = await FileSystem.getInfoAsync(localUri);
  if (!info.exists) {
    const result = await FileSystem.downloadAsync(`${DRIVE}/${encodeURIComponent(fileId)}?alt=media`, localUri, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Drive photo download failed (HTTP ${result.status})`);
    }
  }
  const base64 = await FileSystem.readAsStringAsync(localUri, { encoding: FileSystem.EncodingType.Base64 });
  return `data:${mimeType};base64,${base64}`;
}

