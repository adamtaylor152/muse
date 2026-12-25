// When Muse goes over a video file to make its seek and chapter pictures, and to find intros and credits. Each library
// says for itself (Settings → Libraries, Options): never, with the `analyze-video` task, or as soon as a file is added
// as well. The task's own hours are set under Settings → Health and tasks. It waits while anyone is watching.
import type pg from 'pg';
import { streamingElsewhere } from './acquire.ts';
import { enqueue, type Db } from './jobs.ts';
import { mayCarryOn } from './schedules.ts';

export type Analysis = 'previews' | 'markers';

const choiceOf = (kind: Analysis, file: string) =>
  `coalesce((select al.options->>'${kind}' from work aw join root_folder ar on ar.id = aw.root_folder_id join library al on al.id = ar.library_id where aw.id = ${file}.work_id), 'scheduled')`;

/** SQL: file `f` may be analysed in this pass. `added`: the pass for what has just come in, which only some libraries want. */
export const analysed = (kind: Analysis, added = false, file = 'f') =>
  added ? `${choiceOf(kind, file)} = 'added' and ${file}.imported_at > now() - interval '1 day'` : `${choiceOf(kind, file)} <> 'never'`;

/** Whether a file someone has just started playing may get its pictures now, rather than wait for the task's hours. */
export async function mayAnalyseNow(db: Db, kind: Analysis, fileId: string): Promise<boolean> {
  const { rows: [f] } = await db.query<{ choice: string }>(`select ${choiceOf(kind, 'f')} as choice from file f where f.id = $1`, [fileId]);
  return f?.choice === 'added' || (f?.choice === 'scheduled' && (await mayCarryOn(db, 'analyze-video', {})).ok);
}

/** Called when a file's tracks have been read: has a new one analysed soon, in a library that asks for it. */
export async function analyseAdded(db: pg.Pool, fileId: string) {
  const { rowCount } = await db.query(`select 1 from file f where f.id = $1 and ((${analysed('previews', true)}) or (${analysed('markers', true)}))`, [fileId]);
  // A minute on, so a season that arrives together is gone over together.
  if (rowCount) await enqueue(db, 'analyze-video', { added: true }, { dedupeKey: 'analyze-video:added', runAfter: new Date(Date.now() + 60_000) });
}

/** Whether anyone is watching, on Muse or on a connected server. A paused stream does not count. */
export const someoneWatching = async (db: Db) =>
  streamingElsewhere() || Boolean((await db.query(`select 1 from playback_session where stopped_at is null and state <> 'paused' limit 1`)).rowCount);
