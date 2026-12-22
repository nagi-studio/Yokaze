import type { Track } from '@/types/domain';

export interface SettledRequests<T> {
  values: T[];
  errors: unknown[];
}

export async function settleIndependentRequests<T>(
  requests: readonly Promise<T>[]
): Promise<SettledRequests<T>> {
  const outcomes = await Promise.allSettled(requests);
  const values: T[] = [];
  const errors: unknown[] = [];

  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') values.push(outcome.value);
    else errors.push(outcome.reason);
  }

  return { values, errors };
}

/** Enrich just the newly appended rows. Later pages can finish first. */
export async function hydrateTrackPage(
  rows: Track[],
  offset: number,
  load: (ids: string) => Promise<{ songs: Track[] }>
): Promise<void> {
  const page = rows.slice(offset);
  if (!page.length) return;
  try {
    const { songs } = await load(page.map(track => track.id).join(','));
    const details = new Map(songs.map(track => [track.id, track]));
    page.forEach((track, index) => {
      const detail = details.get(track.id);
      if (detail && rows[offset + index] === track) {
        rows[offset + index] = detail;
      }
    });
  } catch {
    // Search results remain playable even if the optional detail call fails.
  }
}
