import { getCachedAudioQuality } from '../src/utils/audioSource';
import { describe, expect, test } from 'bun:test';
import {
  configureSafeNeteaseApiCache,
  isTrustedTrackSource,
} from '../src/utils/audioCacheIntegrity';

describe('网易云 API 响应缓存安全', () => {
  test('禁用会忽略 query/body 的上游两分钟内存缓存', () => {
    let configured: { enabled: boolean } | undefined;
    configureSafeNeteaseApiCache({
      options(options) {
        configured = options;
      },
    });

    expect(configured).toEqual({ enabled: false });
  });
});

describe('历史音频缓存可信标记', () => {
  test('旧记录没有校验标记时按需失效，避免继续播放已经串台的音频', () => {
    expect(isTrustedTrackSource({ id: 1868238759 }, 1868238759)).toBe(false);
    expect(
      isTrustedTrackSource(
        { id: 1868238759, validatedTrackID: 1868238759 },
        1868238759
      )
    ).toBe(true);
    expect(
      isTrustedTrackSource(
        { id: 1868238759, validatedTrackID: 2001472 },
        1868238759
      )
    ).toBe(false);
  });
});

describe('历史音频缓存的实际音质', () => {
  test('QQ FLAC 根据音频字节和时长修正历史 128k 标记', () => {
    const source = new ArrayBuffer(625_000);
    new Uint8Array(source).set([0x66, 0x4c, 0x61, 0x43]);
    const record = { source, from: 'unm:qq', bitRate: 128_000 };

    expect(getCachedAudioQuality(record, 10_000)).toEqual({
      format: 'flac',
      actualBitrate: 500_000,
    });
    expect(getCachedAudioQuality(record)).toEqual({
      format: 'flac',
      actualBitrate: 0,
    });
  });

  test('QQ MP3 的 128k 标记保留来源码率', () => {
    const source = new ArrayBuffer(200_000);
    new Uint8Array(source).set([0x49, 0x44, 0x33]);
    expect(
      getCachedAudioQuality(
        { source, from: 'unm:qq', bitRate: 128_000 },
        10_000
      )
    ).toEqual({ format: 'mp3', actualBitrate: 128_000 });
  });
});
