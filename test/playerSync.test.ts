import { expect, mock, test } from 'bun:test';
import { createPlayerSync } from '../src/utils/playerSync';

const paused = { currentTrack: { id: 42 }, playing: false, progress: 12 };

test('本地存储写入失败不影响播放上报，下一次仍能补存断点', () => {
  let writes = 0;
  const publish = mock(async () => {});
  const sync = createPlayerSync(() => {
    if (++writes === 1) throw new Error('quota');
  }, publish);
  sync.persist(12);
  sync.sync(paused);
  sync.persist(12);
  sync.persist(12);
  expect(writes).toBe(2);
  expect(publish).toHaveBeenCalledTimes(1);
});

test('暂停五分钟只保存一次位置，每 30 秒保留心跳，切歌拖动和重连立即同步', async () => {
  let time = 0;
  const save = mock((_progress: number) => {});
  const publish = mock(async () => {});
  const sync = createPlayerSync(save, publish, () => time);
  for (; time < 300_000; time += 1000) {
    sync.persist(paused.progress);
    sync.sync({ ...paused });
    await Promise.resolve();
  }
  expect(save).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(10);
  const seek = { ...paused, progress: 45 };
  const next = { ...paused, currentTrack: { id: 7 }, progress: 0 };
  for (const state of [seek, next, next]) {
    sync.persist(state.progress);
    sync.sync(state);
    await Promise.resolve();
  }
  sync.sync(next, true);
  expect(publish).toHaveBeenCalledTimes(13);
  expect(save.mock.calls).toEqual([[12], [45], [0]]);
});

test('慢请求期间只保留最新状态，旧进度不会覆盖新的暂停位置', async () => {
  const calls: number[] = [];
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => {
    finish = resolve;
  });
  const sync = createPlayerSync(
    () => {},
    state => {
      calls.push(state.progress);
      return delayed;
    }
  );
  sync.sync({ ...paused, playing: true });
  sync.sync({ ...paused, playing: true, progress: 13 });
  sync.sync({ ...paused, progress: 28 });
  expect(calls).toEqual([12]);
  finish();
  await delayed;
  expect(calls).toEqual([12, 28]);
});

test('同步失败后暂停也能重试，播放期间逐次上报，网页仍保存断点', async () => {
  const publish = mock(async () => {
    throw new Error('restarting');
  });
  const sync = createPlayerSync(() => {}, publish);
  sync.sync(paused);
  await Promise.resolve();
  sync.sync(paused);
  expect(publish).toHaveBeenCalledTimes(2);
  const playing = mock(async () => {});
  const active = createPlayerSync(() => {}, playing);
  for (const progress of [1, 2, 3]) {
    active.sync({ ...paused, playing: true, progress });
    await Promise.resolve();
  }
  expect(playing).toHaveBeenCalledTimes(3);
  const save = mock((_progress: number) => {});
  const web = createPlayerSync(save, null);
  web.persist(12);
  web.sync(paused);
  expect(save).toHaveBeenCalledWith(12);
});
