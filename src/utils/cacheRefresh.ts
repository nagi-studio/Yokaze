import { getAppStoreIfReady } from '@/stores/accessor';
import { createKeyedTaskPool } from '@/utils/cacheStats';
import type { TrackCollectionResponse } from '@/api/types';
import type { Track, TrackPrivilege } from '@/types/domain';

// Keep existing numeric IDs for public lyrics. A cloud song can have
// different embedded lyrics for each owner.
export function lyricKey(songId: number, owner?: number) {
  return owner === undefined ? songId : `cloud:${owner}:${songId}`;
}

export interface TrackDetailRecord {
  id: number;
  detail: Track;
  privileges?: TrackPrivilege;
  updateTime: number;
}

export async function readTrackDetails(
  ids: string[],
  bulkGet: (keys: number[]) => Promise<(TrackDetailRecord | undefined)[]>
): Promise<TrackCollectionResponse | undefined> {
  const keys = ids.map(Number);
  if (keys.some((id, i) => !Number.isFinite(id) || String(id) !== ids[i])) {
    return undefined;
  }
  // Dexie preserves request order, repeated IDs and holes.
  const rows = await bulkGet(keys);
  const songs: Track[] = [];
  const privileges: TrackPrivilege[] = [];
  for (const row of rows) {
    if (!row) return undefined;
    songs.push(row.detail);
    privileges.push(row.privileges ?? { id: row.id });
  }
  return { songs, privileges };
}

const refreshOnce = createKeyedTaskPool();

function requestScope() {
  const store = getAppStoreIfReady();
  const settings = store?.settings;
  const proxy = settings?.proxyConfig;
  return [
    store?.data?.loginMode,
    store?.data?.user?.userId,
    settings?.enableRealIP && settings.realIP,
    proxy?.protocol,
    proxy?.server,
    proxy?.port,
  ];
}

/** Start one refresh in parallel with the cache read. On a miss it becomes
 * the foreground result, including any network error. */
export async function readWithRefresh<T>(
  key: readonly (string | number)[],
  read: () => Promise<T | undefined>,
  refresh: () => Promise<T>
): Promise<T> {
  const pending = refreshOnce(JSON.stringify([requestScope(), key]), refresh);
  // The network can fail before IndexedDB settles, even on a cache hit.
  void pending.catch(() => undefined);
  const cached = await read().catch(() => undefined);
  return cached ?? pending;
}
