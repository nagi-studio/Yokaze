import type { Track } from '@/types/domain';

interface Snapshot {
  currentTrack: Track;
  playing: boolean;
  progress: number;
}

const PAUSED_HEARTBEAT_MS = 30_000;

/** Serialize updates so a delayed request can never overtake a pause or seek. */
export function createPlayerSync(
  save: (progress: number) => void,
  publish: ((snapshot: Snapshot) => Promise<void>) | null,
  now = () => performance.now()
) {
  let saved: number | undefined;
  let last: Snapshot | undefined;
  let sentAt = 0;
  let sending = false;
  let pending: Snapshot | undefined;

  async function flush() {
    if (sending || !publish) return;
    sending = true;
    try {
      while (pending) {
        last = pending;
        pending = undefined;
        sentAt = now();
        try {
          await publish(last);
        } catch {
          // Retry the latest state on the next tick, even while paused.
          last = undefined;
        }
      }
    } finally {
      sending = false;
    }
  }

  function persist(progress: number) {
    if (progress === saved) return;
    try {
      save(progress);
      saved = progress;
    } catch {
      // Storage quota errors must not interrupt playback or desktop events.
    }
  }

  function sync(snapshot: Snapshot, force = false) {
    if (!publish) return;
    const previous = pending ?? last;
    if (
      !force &&
      !snapshot.playing &&
      previous?.playing === false &&
      previous.currentTrack === snapshot.currentTrack &&
      previous.progress === snapshot.progress &&
      now() - sentAt < PAUSED_HEARTBEAT_MS
    )
      return;
    pending = snapshot;
    void flush();
  }

  return { persist, sync };
}
