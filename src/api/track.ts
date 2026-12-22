import { getAppStore } from '@/stores/accessor';
import { fetchNeteaseLyrics } from '@/services/playbackSource';
import { fetchTrackDetails } from '@/services/detailSource';
import request from '@/utils/request';
import { lyricKey, readWithRefresh } from '@/utils/cacheRefresh';
import { mapTrackPlayableStatus } from '@/utils/common';
import {
  cacheTrackDetails,
  getTrackDetailFromCache,
  cacheLyric,
  getLyricFromCache,
} from '@/utils/db';
import type { Track } from '@/types/domain';
import type { LyricsResponse } from '@/utils/lyrics';
import type { ApiResponse, TrackCollectionResponse } from './types';
import {
  decodeApiResponse,
  decodeArray,
  decodeNumber,
  decodeOptionalNumber,
  decodeOptionalString,
  decodeRecord,
  decodeString,
  decodeTrack,
} from './decoders';
import type { DecodeContext, Decoder, ValueDecoder } from './decoders';

function decodeLyricPayload(
  input: unknown,
  context: DecodeContext,
  field: string
): { lyric?: string } {
  const payload = decodeRecord(input, context, field);
  const lyric = decodeOptionalString(
    payload['lyric'],
    context,
    `${field}.lyric`
  );
  return { ...payload, ...(lyric === undefined ? {} : { lyric }) };
}

const decodeCloudLyricResponse: Decoder<{
  lrc?: string | { lyric?: string };
}> = (input, context) => {
  const response = decodeRecord(input, context);
  if (response['lrc'] === undefined) return {};
  return {
    lrc:
      typeof response['lrc'] === 'string'
        ? decodeString(response['lrc'], context, '$.lrc')
        : decodeLyricPayload(response['lrc'], context, '$.lrc'),
  };
};

const decodeTrackDataResponse: Decoder<ApiResponse & { data: Track[] }> = (
  input,
  context
) => {
  const response = decodeRecord(input, context);
  return {
    ...response,
    data: decodeArray(response['data'], context, '$.data', decodeTrack),
  };
};

export function getTrackDetail(
  ids: number | string
): Promise<TrackCollectionResponse> {
  const list = String(ids);
  return readWithRefresh(
    ['track', list],
    () => getTrackDetailFromCache(list.split(',')),
    async () => {
      const data = await fetchTrackDetails(list);
      cacheTrackDetails(data.songs, data.privileges);
      return data;
    }
  ).then(result => {
    result.songs = mapTrackPlayableStatus(result.songs, result.privileges);
    return result;
  });
}

export function getLyric(id: number): Promise<LyricsResponse> {
  const key = lyricKey(id);
  const fetchLatest = () => {
    // Typed sidecar endpoint (core::ncm lyric_new), shared with the TUI.
    return fetchNeteaseLyrics(id).then(result => {
      cacheLyric(key, result);
      return result;
    });
  };

  return readWithRefresh(
    ['lyric', key],
    () => getLyricFromCache(key),
    fetchLatest
  );
}

export function getCloudLyric(
  songId: number,
  userId: number
): Promise<LyricsResponse> {
  const key = lyricKey(songId, userId);
  const fetchLatest = () => {
    return request<{ lrc?: string | { lyric?: string } }>(
      {
        url: '/api',
        method: 'get',
        params: {
          uri: `/api/cloud/lyric/get`,
          data: {
            songId,
            userId,
            lv: '-1',
            kv: '-1',
          },
          crypto: 'eapi',
        },
      },
      decodeCloudLyricResponse
    ).then(result => {
      const lrc =
        typeof result.lrc === 'string' ? { lyric: result.lrc } : result.lrc;
      const normalized: LyricsResponse = lrc === undefined ? {} : { lrc };
      cacheLyric(key, normalized);
      return normalized;
    });
  };

  return readWithRefresh(
    ['lyric', key],
    () => getLyricFromCache(key),
    fetchLatest
  );
}

export function topSong(
  type: number
): Promise<ApiResponse & { data: Track[] }> {
  return request<ApiResponse & { data: Track[] }>(
    {
      url: '/top/song',
      method: 'get',
      params: {
        type,
      },
    },
    decodeTrackDataResponse
  );
}

export function scrobble(params: {
  id: number;
  sourceid: number | string;
  time?: number;
  timestamp?: number;
}): Promise<ApiResponse> {
  params.timestamp = new Date().getTime();
  return request<ApiResponse>(
    {
      url: '/scrobble',
      method: 'get',
      params,
    },
    decodeApiResponse
  );
}
