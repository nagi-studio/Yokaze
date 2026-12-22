import { expect, test } from 'bun:test';
import {
  hydrateTrackPage,
  settleIndependentRequests,
} from '../src/services/searchBatches';
import type { Track } from '../src/types/domain';

test('搜索批次保留成功结果并单独报告失败请求', async () => {
  const failure = new Error('MV endpoint unavailable');
  const result = await settleIndependentRequests([
    Promise.resolve({ type: 'artists', count: 3 }),
    Promise.reject(failure),
    Promise.resolve({ type: 'tracks', count: 16 }),
  ]);

  expect(result.values).toEqual([
    { type: 'artists', count: 3 },
    { type: 'tracks', count: 16 },
  ]);
  expect(result.errors).toEqual([failure]);
});

test('搜索只补本页详情，逆序完成也保留十页结果和原始排序', async () => {
  const rows: Track[] = [];
  const complete: (() => void)[] = [];
  const requests: Promise<void>[] = [];
  let count = 0;
  for (let offset = 0; offset < 300; offset += 30) {
    rows.push(...Array.from({ length: 30 }, (_, i) => ({ id: offset + i })));
    requests.push(
      hydrateTrackPage(
        rows,
        offset,
        ids =>
          new Promise(resolve => {
            const songs = ids
              .split(',')
              .map(id => ({ id: Number(id), name: id }));
            count += songs.length;
            complete.push(() => resolve({ songs: songs.reverse() }));
          })
      )
    );
  }
  for (const finish of complete.reverse()) finish();
  await Promise.all(requests);
  expect(count).toBe(300);
  expect(rows).toHaveLength(300);
  expect(rows.every((row, i) => row.id === i && row.name === String(i))).toBe(
    true
  );
});

test('详情缺失或失败时保留搜索结果，迟到的数据不会覆盖替换后的行', async () => {
  const rows: Track[] = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const pending = hydrateTrackPage(rows, 0, async () => ({
    songs: [
      { id: 1, name: 'stale' },
      { id: 3, name: 'ok' },
    ],
  }));
  rows[0] = { id: 1, name: 'new' };
  await pending;
  await hydrateTrackPage(rows, 0, async () => {
    throw new Error('offline');
  });
  expect(rows).toEqual([
    { id: 1, name: 'new' },
    { id: 2 },
    { id: 3, name: 'ok' },
  ]);
});
