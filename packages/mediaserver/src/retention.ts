export interface RetentionItem {
  id: string;
  watchedAt?: Date | number;
  viewCount: number;
  addedAt: Date | number;
  /** Required for `onlyIfAllUsersWatched`; unknown counts as not all watched. */
  allUsersWatched?: boolean;
}

export interface RetentionRule {
  keepDaysAfterWatched: number;
  onlyIfAllUsersWatched?: boolean;
}

export interface RetentionCandidate {
  id: string;
  reason: string;
}

const DAY = 86_400_000;
const ms = (d: Date | number) => (typeof d === 'number' ? d : d.getTime());
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Items whose keep window after watching has passed. Pure: same input, same output. */
export function retentionCandidates(items: RetentionItem[], rule: RetentionRule, now: Date | number): RetentionCandidate[] {
  const nowMs = ms(now);
  const out: RetentionCandidate[] = [];
  for (const it of items) {
    if (it.viewCount <= 0 || it.watchedAt === undefined) continue;
    if (rule.onlyIfAllUsersWatched && it.allUsersWatched !== true) continue;
    const days = Math.floor((nowMs - ms(it.watchedAt)) / DAY);
    if (days < rule.keepDaysAfterWatched) continue;
    const who = rule.onlyIfAllUsersWatched ? 'Watched by all users' : 'Watched';
    out.push({ id: it.id, reason: `${who} ${plural(days, 'day')} ago, past the ${rule.keepDaysAfterWatched}-day keep period` });
  }
  return out;
}
