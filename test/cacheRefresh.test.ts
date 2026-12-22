import { expect, mock, test } from 'bun:test';
import {
  lyricKey,
  readTrackDetails,
  readWithRefresh,
} from '../src/utils/cacheRefresh';

test('缓存未命中和并发读取复用同一刷新，接口和账号隔离', async () => {
  const miss = async () => undefined;
  const refresh = mock(async () => 'fresh');
  const results = await Promise.all([
    readWithRefresh(['lyric', lyricKey(42, 1)], miss, refresh),
    readWithRefresh(['lyric', lyricKey(42, 1)], miss, refresh),
    readWithRefresh(['lyric', lyricKey(42, 2)], miss, refresh),
    readWithRefresh(['lyric', lyricKey(42)], miss, refresh),
  ]);
  expect(results).toEqual(['fresh', 'fresh', 'fresh', 'fresh']);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(lyricKey(42)).toBe(42);
  expect(lyricKey(42, 1)).not.toBe(lyricKey(42, 2));
});

test('离线命中保留缓存，未命中返回原错误，下次可以重试', async () => {
  const key = ['album', 12];
  const offline = async () => {
    throw new Error('offline');
  };
  expect(await readWithRefresh(key, async () => 'cached', offline)).toBe(
    'cached'
  );
  await expect(
    readWithRefresh(key, async () => undefined, offline)
  ).rejects.toThrow('offline');
  expect(await readWithRefresh(key, offline, async () => 'new')).toBe('new');
});

test('批量主键读取保留顺序、重复 ID 和权限占位，缺项按整批未命中', async () => {
  const read = mock(async (keys: number[]) =>
    keys.map(id =>
      id === 0
        ? undefined
        : {
            id,
            detail: { id },
            updateTime: 1,
            ...(id === 2 ? { privileges: { id, fee: 1 } } : {}),
          }
    )
  );
  const result = await readTrackDetails(['2', '1', '2'], read);
  expect(read).toHaveBeenCalledWith([2, 1, 2]);
  expect(result?.songs.map(s => s.id)).toEqual([2, 1, 2]);
  expect(result?.privileges).toEqual([
    { id: 2, fee: 1 },
    { id: 1 },
    { id: 2, fee: 1 },
  ]);
  expect(await readTrackDetails(['2', '0'], read)).toBeUndefined();
  expect(await readTrackDetails(['', '01'], read)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});
