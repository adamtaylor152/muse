// When background tasks run. Each has a usual interval in main.ts; an admin can give the ones in SYSTEM_TASKS their own
// (Settings → Health and tasks): every so many hours, once a day at a time, only between two times, or only when started by hand.
import { enqueue, type Db } from './jobs.ts';

/** `until`: a task that carries on for as long as there is work stops at this time, and picks up the next day. */
export type ScheduleRule = { every: number } | { at: string; until?: string } | { off: true };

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

/** When the rule's time of day last came round, and how long after it the task may still start. Times are the server's own clock. */
function lastTurn(rule: { at: string; until?: string }, now: Date) {
  const on = (day: Date, t: string) => { const [h, m] = t.split(':').map(Number) as [number, number]; const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
  const start = on(now, rule.at);
  if (start > now) start.setDate(start.getDate() - 1); // yesterday's, for hours that run past midnight
  if (!rule.until) return { start, end: new Date(start.getTime() + GRACE) };
  const end = on(start, rule.until);
  if (end <= start) end.setDate(end.getDate() + 1);
  return { start, end };
}

/** Whether a task with its own rule should start now. */
export function isDue(rule: ScheduleRule, last: Date | null, now: Date): boolean {
  if ('off' in rule) return false;
  if ('every' in rule) return !last || now.getTime() - last.getTime() >= rule.every * HOUR;
  const { start, end } = lastTurn(rule, now);
  return now < end && (!last || last < start);
}

/** Asked by a task that carries on while there is work: may it do the next part now? One started by hand always may. */
export async function mayCarryOn(db: Db, kind: string, payload: Record<string, unknown> | undefined, now = new Date()): Promise<{ ok: boolean; hours: boolean }> {
  const rule = (await scheduleRules(db)).get(kind);
  const hours = Boolean(rule && 'at' in rule && rule.until);
  if (!rule || payload?.manual || 'every' in rule) return { ok: true, hours };
  return { ok: 'at' in rule && (!rule.until || now < lastTurn(rule, now).end), hours };
}

/** Queues the tasks whose own rule says so. The worker calls this once a minute. */
export async function runOwnSchedules(db: Db, kinds: string[], at?: Date) {
  const rules = [...await scheduleRules(db)].filter(([kind]) => kinds.includes(kind));
  if (!rules.length) return;
  // The database's clock, which also stamps each job: with this machine's, a small difference would run a daily task twice.
  const now = at ?? (await db.query<{ now: Date }>(`select now()`)).rows[0]!.now;
  const { rows } = await db.query<{ key: string; last: Date }>(
    `select dedupe_key as key, max(created_at) as last from job where dedupe_key = any ($1::text[]) group by 1`, [rules.map(([kind]) => KEY + kind)]);
  const last = new Map(rows.map((r) => [r.key, r.last]));
  for (const [kind, rule] of rules) if (isDue(rule, last.get(KEY + kind) ?? null, now)) await enqueue(db, kind, {}, { dedupeKey: KEY + kind });
}
