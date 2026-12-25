// When background tasks run. Each has a usual interval in main.ts; an admin can give the ones in SYSTEM_TASKS their own
// (Settings → Health and tasks): every so many hours, once a day at a time, or only when started by hand.
import { enqueue, type Db } from './jobs.ts';

export type ScheduleRule = { every: number } | { at: string } | { off: true };

const HOUR = 3_600_000;
const GRACE = HOUR; // a server that was off at the chosen time runs the task if it is back within the hour, not at noon
const KEY = 'schedule:'; // one setting per task, so two changes at once cannot undo each other

export async function scheduleRules(db: Db): Promise<Map<string, ScheduleRule>> {
  const { rows } = await db.query<{ key: string; value: ScheduleRule }>(`select key, value from setting where starts_with(key, $1)`, [KEY]);
  return new Map(rows.map((r) => [r.key.slice(KEY.length), r.value]));
}

export async function saveScheduleRule(db: Db, kind: string, rule: ScheduleRule | null) {
  if (rule) await db.query(`insert into setting (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [KEY + kind, JSON.stringify(rule)]);
  else await db.query(`delete from setting where key = $1`, [KEY + kind]);
}

/** Whether a task with its own rule should start now. Times of day are the server's own clock. */
export function isDue(rule: ScheduleRule, last: Date | null, now: Date): boolean {
  if ('off' in rule) return false;
  if ('every' in rule) return !last || now.getTime() - last.getTime() >= rule.every * HOUR;
  const [h, m] = rule.at.split(':').map(Number) as [number, number];
  const time = new Date(now);
  time.setHours(h, m, 0, 0);
  if (time > now) time.setDate(time.getDate() - 1); // yesterday's, for a time just before midnight
  return now.getTime() - time.getTime() < GRACE && (!last || last < time);
}

/** Queues the tasks whose own rule says so. The worker calls this once a minute. */
export async function runOwnSchedules(db: Db, kinds: string[], now = new Date()) {
  const rules = [...await scheduleRules(db)].filter(([kind]) => kinds.includes(kind));
  if (!rules.length) return;
  const { rows } = await db.query<{ key: string; last: Date }>(
    `select dedupe_key as key, max(created_at) as last from job where dedupe_key = any ($1::text[]) group by 1`, [rules.map(([kind]) => KEY + kind)]);
  const last = new Map(rows.map((r) => [r.key, r.last]));
  for (const [kind, rule] of rules) if (isDue(rule, last.get(KEY + kind) ?? null, now)) await enqueue(db, kind, {}, { dedupeKey: KEY + kind });
}
