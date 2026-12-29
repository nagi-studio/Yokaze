import axios from 'axios';
import Dexie from 'dexie';
import type { Table } from 'dexie';
import { getAppStore, getAppStoreIfReady } from '@/stores/accessor';
import { isTrustedTrackSource } from '@/utils/audioCacheIntegrity';
import {
  averageBitrate,
  getCachedAudioQuality,
  inferAudioFormatFromUrl,
  isBetterAudio,
  sniffAudioFormat,
} from '@/utils/audioSource';
import { createKeyedTaskPool, sumTrackSourceStats } from '@/utils/cacheStats';
import { readTrackDetails, type TrackDetailRecord } from '@/utils/cacheRefresh';
import { isCacheLimitExceeded } from '@/utils/cachePolicy';
import { isDesktopRuntime } from '@/utils/runtime';
import type { Track, TrackPrivilege } from '@/types/domain';
import type { SettingsState } from '@/types/persistence';
import type { LyricsResponse } from '@/utils/lyrics';
import type { TrackCollectionResponse } from '@/api/types';
// import pkg from "../../package.json";

export interface TrackSourceRecord {
  id: number;
  validatedTrackID: number;
  source: ArrayBuffer;
  bitRate: number;
  from: string;
  name: string;
  artist: string;
  createTime: number;
}

interface LyricRecord {
  id: number | string;
  lyrics: LyricsResponse;
  updateTime: number;
}

interface AlbumRecord {
  id: number;
  album: TrackCollectionResponse;
  updateTime: number;
}

class YesPlayMusicDatabase extends Dexie {
  trackSources!: Table<TrackSourceRecord, number>;
  trackDetail!: Table<TrackDetailRecord, number>;
  lyric!: Table<LyricRecord, number | string>;
  album!: Table<AlbumRecord, number>;

  constructor() {
    super('yesplaymusic');
  }
}

const db = new YesPlayMusicDatabase();

db.version(4).stores({
  trackDetail: '&id, updateTime',
  lyric: '&id, updateTime',
  album: '&id, updateTime',
});

db.version(3)
  .stores({
    trackSources: '&id, createTime',
  })
  .upgrade(tx =>
    tx
      .table('trackSources')
      .toCollection()
      .modify(
        (track: TrackSourceRecord) =>
          !track.createTime && (track.createTime = new Date().getTime())
      )
  );

db.version(1).stores({
  trackSources: '&id',
});

let tracksCacheBytes = 0;
const runTrackSourceCacheOnce = createKeyedTaskPool();

// Wait until settings are available.
async function waitForSettingsReady(
  timeoutMs = 5000
): Promise<SettingsState | null> {
  const interval = 100;
  const maxTries = Math.ceil(timeoutMs / interval);
  let tries = 0;
  while (getAppStoreIfReady() === null && tries < maxTries) {
    await new Promise(resolve => setTimeout(resolve, interval));
    tries++;
  }
  return getAppStoreIfReady()?.settings ?? null;
}

// Measure existing entries before enforcing the cache limit.
async function initTracksCacheBytes(): Promise<void> {
  if (!isDesktopRuntime) return;
  try {
    await waitForSettingsReady();
    const stats = await sumTrackSourceStats(visitor =>
      db.trackSources.each(visitor)
    );
    tracksCacheBytes = stats.bytes;
    console.debug(
      '[debug][db.js] initTracksCacheBytes, total bytes:',
      tracksCacheBytes
    );
    void trimTrackSourceCache();
  } catch (err) {
    console.debug('[debug][db.js] initTracksCacheBytes failed', err);
  }
}

// Start initialization at module load.
void initTracksCacheBytes();

export async function trimTrackSourceCache(): Promise<void> {
  try {
    while (
      isCacheLimitExceeded(tracksCacheBytes, getAppStore().settings.cacheLimit)
    ) {
      const delCache = await db.trackSources.orderBy('createTime').first();
      if (!delCache) {
        tracksCacheBytes = 0;
        return;
      }

      await db.trackSources.delete(delCache.id);
      tracksCacheBytes = Math.max(
        0,
        tracksCacheBytes - (delCache.source?.byteLength || 0)
      );
      console.debug(
        `[debug][db.js] deleteExcessCacheSuccess, track: ${
          delCache.name
        }, size: ${
          delCache.source?.byteLength || 0
        }, cacheSize:${tracksCacheBytes}`
      );
    }
  } catch (error) {
    console.debug('[debug][db.js] deleteExcessCacheFailed', error);
  }
}

export function cacheTrackSource(
  trackInfo: Track,
  url: string,
  bitRate: number,
  from = 'netease'
) {
  if (!isDesktopRuntime) return;
  const id = trackInfo.id;
  return runTrackSourceCacheOnce(`${id}:${url}`, async () => {
    const existing = await db.trackSources.get(id);
    if (existing && isTrustedTrackSource(existing, id)) {
      const cached = getCachedAudioQuality(existing, trackInfo.dt);
      const hint = inferAudioFormatFromUrl(url);
      if (
        cached.format === 'flac' ||
        (hint &&
          hint === cached.format &&
          bitRate > 0 &&
          !isBetterAudio({ format: hint, actualBitrate: bitRate }, cached))
      ) {
        return null;
      }
    }

    const name = trackInfo.name ?? 'Unknown';
    const artist =
      (trackInfo.ar && trackInfo.ar[0]?.name) ||
      (trackInfo.artists && trackInfo.artists[0]?.name) ||
      'Unknown';
    let cover = trackInfo.al?.picUrl ?? trackInfo.album?.picUrl ?? '';
    if (cover && cover.slice(0, 5) !== 'https') {
      cover = 'https' + cover.slice(4);
    }
    if (cover) {
      void axios.get(`${cover}?param=512y512`);
      void axios.get(`${cover}?param=224y224`);
      void axios.get(`${cover}?param=1024y1024`);
    }

    const { data: source } = await axios.get<ArrayBuffer>(url, {
      responseType: 'arraybuffer',
    });
    const format = sniffAudioFormat(source);
    if (format === null) {
      throw new Error('Downloaded track has no recognized audio format');
    }
    const actualBitrate =
      bitRate === 0 ? averageBitrate(source.byteLength, trackInfo.dt) : bitRate;
    const addedBytes = await db.transaction('rw', db.trackSources, async () => {
      const current = await db.trackSources.get(id);
      if (current && isTrustedTrackSource(current, id)) {
        const cached = getCachedAudioQuality(current, trackInfo.dt);
        if (
          cached.format &&
          !isBetterAudio({ format, actualBitrate }, cached)
        ) {
          return null;
        }
      }
      await db.trackSources.put({
        id,
        validatedTrackID: id,
        source,
        bitRate: actualBitrate,
        from,
        name,
        artist,
        createTime: Date.now(),
      });
      return source.byteLength - (current?.source?.byteLength ?? 0);
    });
    if (addedBytes === null) return null;
    console.debug(`[debug][db.js] cached track 👉 ${name} by ${artist}`);
    tracksCacheBytes = Math.max(0, tracksCacheBytes + addedBytes);
    await trimTrackSourceCache();
    return { trackID: id, source, bitRate: actualBitrate };
  });
}

export async function getTrackSource(
  id: number | string
): Promise<TrackSourceRecord | null> {
  const trackID = Number(id);
  const track = await db.trackSources.get(trackID);
  if (!track) return null;
  if (!isTrustedTrackSource(track, trackID)) {
    // Legacy entries lack track IDs and cannot prove their source URL is safe.
    await deleteTrackSource(trackID);
    console.warn(`[Player] 已丢弃未校验的历史音频缓存：${track.name}`);
    return null;
  }
  console.debug(
    `[debug][db.js] get track from cache 👉 ${track.name} by ${track.artist}`
  );
  return track;
}

export async function deleteTrackSource(id: number | string): Promise<boolean> {
  const trackID = Number(id);
  const track = await db.trackSources.get(trackID);
  if (!track) return false;
  await db.trackSources.delete(trackID);
  tracksCacheBytes = Math.max(
    0,
    tracksCacheBytes - (track.source?.byteLength || 0)
  );
  return true;
}

export function hasTrackSource(id: number | string): Promise<boolean> {
  return db.trackSources
    .where('id')
    .equals(Number(id))
    .count()
    .then(count => count > 0);
}

export function listTrackSourceMigrationIds(): Promise<number[]> {
  return db.trackSources
    .toCollection()
    .primaryKeys()
    .then(keys => keys.filter((key): key is number => typeof key === 'number'));
}

export function readTrackSourceForMigration(
  id: number
): Promise<TrackSourceRecord | undefined> {
  return db.trackSources.get(id);
}

function reportCacheWriteFailure(error: unknown) {
  console.debug('[db] metadata cache write failed', error);
}

export function cacheTrackDetails(
  tracks: Track[],
  privileges: TrackPrivilege[] = []
) {
  const byId = new Map(privileges.map(item => [item.id, item]));
  const updateTime = Date.now();
  const records = tracks.map(detail => {
    const privilege = byId.get(detail.id);
    return {
      id: detail.id,
      detail,
      ...(privilege === undefined ? {} : { privileges: privilege }),
      updateTime,
    };
  });
  void db.trackDetail.bulkPut(records).catch(reportCacheWriteFailure);
}

export function getTrackDetailFromCache(ids: string[]) {
  return readTrackDetails(ids, keys => db.trackDetail.bulkGet(keys));
}

export function cacheLyric(id: number | string, lyrics: LyricsResponse): void {
  void db.lyric
    .put({
      id,
      lyrics,
      updateTime: new Date().getTime(),
    })
    .catch(reportCacheWriteFailure);
}

export function getLyricFromCache(
  id: number | string
): Promise<LyricsResponse | undefined> {
  return db.lyric.get(id).then(result => {
    if (!result) return undefined;
    return result.lyrics;
  });
}

export function cacheAlbum(id: number, album: TrackCollectionResponse): void {
  void db.album
    .put({
      id: Number(id),
      album,
      updateTime: new Date().getTime(),
    })
    .catch(reportCacheWriteFailure);
}

export function getAlbumFromCache(
  id: number
): Promise<TrackCollectionResponse | undefined> {
  return db.album.get(Number(id)).then(result => {
    if (!result) return undefined;
    return result.album;
  });
}

export function countDBSize(): Promise<{ bytes: number; length: number }> {
  return sumTrackSourceStats(visitor => db.trackSources.each(visitor)).then(
    res => {
      tracksCacheBytes = res.bytes;
      console.debug(
        `[debug][db.js] load tracksCacheBytes: ${tracksCacheBytes}`
      );
      return res;
    }
  );
}

export async function clearTrackSourceCache(): Promise<void> {
  await db.trackSources.clear();
  tracksCacheBytes = 0;
}
