export type TransferDirection = 'sent' | 'received';
export type TransferStatus =
  | 'pending'
  | 'active'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface HistoryFileEntry {
  fileId: string;
  fileName: string;
  relativePath: string;
  mimeType: string;
  fileSize: number;
  sha256?: string;
  verified?: boolean;
}

export interface TransferHistoryEntry {
  transferId: string;
  peerName: string;
  peerPlatform: 'android' | 'web';
  direction: TransferDirection;
  status: TransferStatus;
  totalBytes: number;
  transferredBytes: number;
  durationMs: number;
  createdAt: number;
  completedAt?: number;
  files: HistoryFileEntry[];
  errorMessage?: string;
}

export interface LocalSettings {
  deviceId: string;
  deviceName: string;
  signalingUrl: string;
  useFileSystemAccess: boolean;
  notificationsEnabled: boolean;
}

const DB_NAME = 'droplink_db';
const DB_VERSION = 1;
const STORE_HISTORY = 'transfers';
const SETTINGS_KEY = 'droplink_settings_v1';

function detectDefaultDeviceName(): string {
  const ua = navigator.userAgent;
  const browser = ua.includes('Edg/') ? 'Edge' : ua.includes('Chrome/') ? 'Chrome' : 'Browser';
  const os = ua.includes('Windows') ? 'Windows' : ua.includes('Mac') ? 'macOS' : ua.includes('Android') ? 'Android' : 'Desktop';
  return `${os} ${browser}`;
}

export function loadSettings(): LocalSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Partial<LocalSettings>;
        if (typeof obj.deviceId === 'string' && obj.deviceId && typeof obj.deviceName === 'string' && obj.deviceName) {
          return {
            deviceId: obj.deviceId,
            deviceName: obj.deviceName,
            signalingUrl: typeof obj.signalingUrl === 'string' && obj.signalingUrl.trim() ? obj.signalingUrl : 'ws://localhost:8080',
            useFileSystemAccess: typeof obj.useFileSystemAccess === 'boolean' ? obj.useFileSystemAccess : true,
            notificationsEnabled: typeof obj.notificationsEnabled === 'boolean' ? obj.notificationsEnabled : false,
          };
        }
      }
    }
  } catch {
    // Fall through to defaults
  }
  const fresh: LocalSettings = {
    deviceId: crypto.randomUUID(),
    deviceName: detectDefaultDeviceName(),
    signalingUrl: 'ws://localhost:8080',
    useFileSystemAccess: true,
    notificationsEnabled: false,
  };
  saveSettings(fresh);
  return fresh;
}

export function saveSettings(settings: LocalSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage quota or private mode
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const store = db.createObjectStore(STORE_HISTORY, { keyPath: 'transferId' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('IndexedDB open blocked'));
    };
  });
  return dbPromise;
}

export async function getAllHistory(): Promise<TransferHistoryEntry[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).getAll();
      req.onsuccess = () => {
        const rows = (req.result as TransferHistoryEntry[]) ?? [];
        rows.sort((a, b) => (Number.isFinite(b.createdAt) ? b.createdAt : 0) - (Number.isFinite(a.createdAt) ? a.createdAt : 0));
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    return [];
  }
}

export async function putHistoryEntry(entry: TransferHistoryEntry): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HISTORY, 'readwrite');
      tx.objectStore(STORE_HISTORY).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    // Ignore storage errors gracefully
  }
}

export async function deleteHistoryEntry(transferId: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HISTORY, 'readwrite');
      tx.objectStore(STORE_HISTORY).delete(transferId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    // Ignore storage errors gracefully
  }
}

export async function clearAllHistory(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HISTORY, 'readwrite');
      tx.objectStore(STORE_HISTORY).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
  } catch {
    // Ignore storage errors gracefully
  }
}
