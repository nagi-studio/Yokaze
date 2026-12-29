import { describe, expect, test } from 'bun:test';
import {
  createBlobAudioSource,
  createRemoteAudioSource,
  choosePlaybackSource,
  isBetterAudio,
  meetsQuality,
  unblockedQuality,
  discardFailedCache,
  getAudioSourceOriginsAfter,
  isCacheCorruptionError,
  normalizeAudioFormat,
  resolveAudioSource,
  toHowlSourceOptions,
} from '../src/utils/audioSource';

describe('音质优先', () => {
  const track = (origin: string, format: string, actualBitrate = 0) =>
    createRemoteAudioSource('https://example.com/test.' + format, {
      origin,
      format,
      actualBitrate,
    });
  const noOther = async () => null;

  test('按实际授权文件识别音质，不采信查询参数里的文件名', () => {
    expect(
      unblockedQuality('qq', 'https://example.com/M800xx.mp3?file=F000xx.flac')
    ).toEqual({ format: 'mp3', actualBitrate: 320000 });
    expect(unblockedQuality('qq', 'https://example.com/M500xx.mp3')).toEqual({
      format: 'mp3',
      actualBitrate: 128000,
    });
    expect(
      unblockedQuality('qq', 'https://example.com/F000xx.flac?token=fixture')
    ).toEqual({ format: 'flac' });
    expect(
      unblockedQuality('qq', 'https://example.com/stream?file=F000xx.flac')
        .format
    ).toBeNull();
  });

  test('仅同编码有损流比较码率，无损流不按文件大小排序', () => {
    const low = track('netease', 'mp3', 128000);
    expect(isBetterAudio(track('unm', 'mp3', 320000), low)).toBe(true);
    expect(isBetterAudio(track('unm', 'aac', 320000), low)).toBe(false);
    expect(
      isBetterAudio(
        track('unm', 'flac', 950000),
        track('netease', 'flac', 700000)
      )
    ).toBe(false);
    expect(meetsQuality(low, 'flac')).toBe(false);
    expect(meetsQuality(low, 128000)).toBe(true);
    expect(meetsQuality(track('cache', 'flac'), 999000)).toBe(true);
  });

  test('QQ 无损胜出，打开失败时保留原平台及其它备用源', async () => {
    const mp3 = track('netease', 'mp3', 128000);
    const flac = track('unm', 'flac');
    const other = track('unm', 'aac');
    const winner = await choosePlaybackSource(
      Promise.resolve(mp3),
      Promise.resolve(flac),
      null,
      async () => other
    );
    expect(winner).toBe(flac);
    expect(await winner?.retry?.()).toBe(mp3);
    expect(await mp3.retry?.()).toBe(other);
  });

  test('限时从首个有效结果开始，同档优先网易云，超时不阻塞播放', async () => {
    const native = track('netease', 'mp3', 320000);
    const qq = track('unm', 'mp3', 320000);
    const late = Promise.withResolvers<typeof native>();
    const chosen = await choosePlaybackSource(
      late.promise,
      Promise.resolve(qq),
      null,
      noOther,
      5
    );
    expect(chosen).toBe(qq);
    late.resolve(native);
    expect(await chosen?.retry?.()).toBe(native);
    const delayed = new Promise<typeof native>(resolve =>
      setTimeout(() => resolve(native), 10)
    );
    expect(
      await choosePlaybackSource(
        delayed,
        Promise.resolve(null),
        null,
        noOther,
        1
      )
    ).toBe(native);
    expect(
      await choosePlaybackSource(
        Promise.resolve(native),
        Promise.resolve(qq),
        null,
        noOther
      )
    ).toBe(native);
  });

  test('顺序搜索从备用源升级失败时回到本地副本', async () => {
    const cache = track('cache', 'mp3', 128000);
    const stream = track('unm', 'flac');
    const selected = await choosePlaybackSource(
      Promise.resolve(stream),
      Promise.resolve(null),
      cache,
      noOther
    );
    expect(selected).toBe(stream);
    expect(await selected?.retry?.()).toBe(cache);
    expect(await cache.retry?.()).toBeNull();
  });

  test('升级失败先用缓存，缓存损坏后只取剩余候选，迟到结果不重新解析', async () => {
    const cache = track('cache', 'mp3', 128000);
    const native = track('netease', 'flac');
    const qq = track('unm', 'mp3', 320000);
    const late = Promise.withResolvers<typeof qq>();
    const selected = await choosePlaybackSource(
      Promise.resolve(native),
      late.promise,
      cache,
      noOther
    );
    expect(selected).toBe(native);
    expect(await selected?.retry?.()).toBe(cache);
    late.resolve(qq);
    expect(await cache.retry?.()).toBe(qq);
    expect(await qq.retry?.()).toBeNull();
  });

  test('原平台和 QQ 都能升级时按质量回退，最后使用离线副本', async () => {
    const cache = track('cache', 'mp3', 128000);
    const native = track('netease', 'mp3', 320000);
    const qq = track('unm', 'flac');
    const other = track('unm', 'aac');
    const selected = await choosePlaybackSource(
      Promise.resolve(native),
      Promise.resolve(qq),
      cache,
      async () => other
    );
    expect(selected).toBe(qq);
    expect(await qq.retry?.()).toBe(native);
    expect(await native.retry?.()).toBe(cache);
    expect(await cache.retry?.()).toBe(other);
  });

  test('原平台编码不可比时仍可用 QQ 同编码的高码率升级缓存', async () => {
    const qq = track('unm', 'mp3', 320000);
    const chosen = await choosePlaybackSource(
      Promise.resolve(track('netease', 'aac', 192000)),
      Promise.resolve(qq),
      track('cache', 'mp3', 128000),
      noOther
    );
    expect(chosen).toBe(qq);
  });

  test('保留离线副本，只用明确更好的流升级，升级失败仍能播放缓存', async () => {
    const cache = track('cache', 'mp3', 128000);
    const native = track('netease', 'flac');
    const missing = Promise.resolve(null);
    expect(await choosePlaybackSource(missing, missing, cache, noOther)).toBe(
      cache
    );
    const better = await choosePlaybackSource(
      Promise.resolve(native),
      missing,
      cache,
      noOther
    );
    expect(better).toBe(native);
    expect(await better?.retry?.()).toBe(cache);
    expect(
      await choosePlaybackSource(missing, missing, null, async () => native)
    ).toBe(native);
  });
});

describe('音频格式识别', () => {
  test('缓存里的 FLAC 文件头会生成带正确 MIME 和 Howler 格式的 Blob', () => {
    const source = createBlobAudioSource(
      new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0]),
      () => 'blob:test-flac',
      'cache'
    );

    expect(source.format).toBe('flac');
    expect(source.mimeType).toBe('audio/flac');
    expect(toHowlSourceOptions(source)).toEqual({
      src: [source.url],
      format: 'flac',
    });
  });

  test('网易云返回的大小写和别名格式会被规范化', () => {
    expect(normalizeAudioFormat('FLAC')).toBe('flac');
    expect(normalizeAudioFormat('mpeg')).toBe('mp3');
    expect(normalizeAudioFormat('x-m4a')).toBe('m4a');
  });

  test('没有扩展名的第三方签名 URL 保留 MP3 兼容提示', () => {
    expect(
      createRemoteAudioSource('https://example.com/signed?id=1', {
        origin: 'unm',
        fallbackFormat: 'mp3',
      }).format
    ).toBe('mp3');
  });

  test('Ogg 容器会继续区分 Opus，RIFF 非 WAVE 不会误报音频', () => {
    expect(
      createBlobAudioSource(
        new TextEncoder().encode('OggS____OpusHead'),
        blob => blob
      ).format
    ).toBe('opus');
    expect(
      createBlobAudioSource(
        new TextEncoder().encode('RIFF____AVI '),
        blob => blob
      ).format
    ).toBeNull();
  });
});

describe('音源失败降级顺序', () => {
  test('坏缓存之后重新请求网易云，再尝试 UNM', () => {
    expect(getAudioSourceOriginsAfter('cache')).toEqual(['netease', 'unm']);
  });

  test('网易云直链格式不可用时仍会尝试 UNM，但不会无限循环', () => {
    expect(getAudioSourceOriginsAfter('netease')).toEqual(['unm']);
    expect(getAudioSourceOriginsAfter('unm')).toEqual([]);
  });

  test('坏缓存与空网易云直链会实际落到 UNM，且每层只请求一次', async () => {
    const calls: string[] = [];
    const source = await resolveAudioSource(
      {
        cache: async () => {
          calls.push('cache');
          throw new Error('失败后的降级不应重新读取坏缓存');
        },
        netease: async () => {
          calls.push('netease');
          throw new Error('直链请求失败');
        },
        unm: async () => {
          calls.push('unm');
          return createRemoteAudioSource('https://example.com/audio.mp3', {
            origin: 'unm',
          });
        },
      },
      'cache',
      origin => calls.push(`${origin}:error`)
    );

    expect(calls).toEqual(['netease', 'netease:error', 'unm']);
    expect(source?.origin).toBe('unm');
  });

  test('只有解码类错误才算缓存损坏，网络错误不能误删离线副本', () => {
    // MediaError: 3 = DECODE, 4 = SRC_NOT_SUPPORTED → 真损坏
    expect(isCacheCorruptionError(3)).toBe(true);
    expect(isCacheCorruptionError(4)).toBe(true);
    // 2 = NETWORK（Sidecar 重启 / 回环断开）以及未知形态 → 保留缓存
    expect(isCacheCorruptionError(2)).toBe(false);
    expect(isCacheCorruptionError(1)).toBe(false);
    expect(isCacheCorruptionError(undefined)).toBe(false);
    expect(isCacheCorruptionError('Decoding failed')).toBe(false);
  });

  test('删除毒缓存失败只记录错误，不阻断后续音源降级', async () => {
    const errors: string[] = [];
    expect(
      await discardFailedCache(
        async () => {
          throw new Error('IndexedDB busy');
        },
        123,
        error =>
          errors.push(error instanceof Error ? error.message : String(error))
      )
    ).toBe(false);
    expect(errors).toEqual(['IndexedDB busy']);
  });
});
