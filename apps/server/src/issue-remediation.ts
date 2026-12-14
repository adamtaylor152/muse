// Actionable Media Issue Auto-Fix Studio (Overseerr Issues 2.0):
// Inspects user-reported playback/subtitle/wrong-file issues, recommends contextual 1-click fixes
// (fetch subtitles, lossless Direct-Play optimize, ffmpeg integrity verify, or blocklist & replace release),
// posts automatic progress/resolution comments, and auto-resolves pending replacement issues on import.
import { basename } from 'node:path';
import type { Aggregator } from '@muse/cache';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { addToBlocklist, qualityLabel, recycle } from './acquire.ts';
import { parse } from '@muse/parser';
import { can } from './auth.ts';
import { enqueue, logActivity, publish } from './jobs.ts';
import { checkFileIntegrity, optimizeMediaFile, type OptimizerAction, type OptimizerRunner } from './media-optimizer.ts';
import { sendNotification } from './routes-people.ts';
import { fetchMissingSubtitles } from './subtitles.ts';

export type RemediationActionId = 'fetch-subtitles' | 'optimize-direct-play' | 'check-integrity' | 'replace-release';

export type RecommendedFix = {
  action: RemediationActionId;
  label: string;
  description: string;
  primary: boolean;
  available: boolean;
  optimizerAction?: Exclude<OptimizerAction, 'integrity-check'>;
};

/** Computes contextual 1-click remediation actions for an open media issue based on its kind, file facts, and message. */
export function recommendedFixesForIssue(issue: {
  kind: string;
  message: string;
  hasFile: boolean;
  filePath?: string | null;
  facts?: Record<string, unknown> | null;
}): RecommendedFix[] {
  const msg = issue.message.toLowerCase();
  const ext = issue.filePath?.split('.').pop()?.toLowerCase() ?? '';
  const isLegacyContainer = ext === 'avi' || ext === 'wmv' || ext === 'ts' || ext === 'm2ts';
  const audioCodecs = Array.isArray(issue.facts?.audioCodecs) ? (issue.facts.audioCodecs as string[]) : [];
  const onlyLosslessAudio = audioCodecs.length > 0 && audioCodecs.every((c) => c === 'truehd' || c === 'dts-hd-ma' || c === 'dts-x' || c === 'flac');

  const bestOptAction: Exclude<OptimizerAction, 'integrity-check'> = isLegacyContainer
    ? 'remux-mkv'
    : onlyLosslessAudio || issue.kind === 'audio'
      ? 'add-compat-audio'
      : ext === 'mp4'
        ? 'remux-mp4-faststart'
        : 'add-compat-audio';

  const fixes: RecommendedFix[] = [];

  if (issue.kind === 'subtitles' || /sub(title)?s?|caption|sync/i.test(msg)) {
    fixes.push({
      action: 'fetch-subtitles',
      label: 'Fetch missing subtitles',
      description: 'Search Aggregator & subtitle providers and download matching sidecar .srt files.',
      primary: issue.kind === 'subtitles',
      available: issue.hasFile,
    });
  }

  if (issue.kind === 'audio' || issue.kind === 'video' || /transcod|buffer|codec|sound|audio|no sound|play/i.test(msg)) {
    fixes.push({
      action: 'optimize-direct-play',
      label: bestOptAction === 'remux-mkv' ? 'Remux to MKV (Direct Play)' : bestOptAction === 'remux-mp4-faststart' ? 'Optimize MP4 faststart' : 'Add compatible AAC/AC3 audio',
      description: 'Run a lossless ffmpeg Direct-Play fix in place without re-encoding video.',
      primary: issue.kind === 'audio',
      available: issue.hasFile,
      optimizerAction: bestOptAction,
    });
    fixes.push({
      action: 'check-integrity',
      label: 'Verify file integrity',
      description: 'Run an ffmpeg container & stream decode check to catch corrupt downloads.',
      primary: false,
      available: issue.hasFile,
    });
  }

  fixes.push({
    action: 'replace-release',
    label: 'Blocklist & grab replacement',
    description: 'Blocklist the current release, move the bad file to the recycle folder, and search for a fresh copy.',
    primary: issue.kind === 'wrong' || issue.kind === 'video' || !fixes.some((f) => f.primary),
    available: issue.hasFile,
  });

  return fixes;
}

/** Auto-resolves open replacement-pending issues when a fresh file imports for the same work, notifying the reporter. */
export async function autoResolveIssuesOnImport(db: pg.Pool, workId: string, fetchImpl?: typeof fetch): Promise<number> {
  const { rows: openIssues } = await db.query<{ id: string; user_id: string | null }>(
    `select i.id, i.user_id
     from issue i
     where i.work_id = $1 and i.status = 'open'
       and exists (
         select 1 from issue_comment c
         where c.issue_id = i.id and c.message like '[Auto-Fix] Replacement search queued%'
       )`,
    [workId],
  );
  if (!openIssues.length) return 0;
  for (const issue of openIssues) {
    await db.query(`update issue set status = 'resolved', resolved_at = now() where id = $1`, [issue.id]);
    await db.query(
      `insert into issue_comment (issue_id, user_id, message) values ($1, null, '[Auto-Fix] Replacement release imported — issue automatically resolved.')`,
      [issue.id],
    );
    await sendNotification(db, { type: 'issue.resolved', workId, userId: issue.user_id ?? undefined, message: 'A replacement copy has been imported.' }, fetchImpl).catch(() => undefined);
  }
  publish('activity', { kind: 'issue-auto-resolved', workId, count: openIssues.length });
  return openIssues.length;
}

export function issueRemediationRoutes(
  app: FastifyInstance,
  { db, fetch: f, agg, optimizerRunner }: { db: pg.Pool; fetch?: typeof fetch; agg?: Aggregator; optimizerRunner?: OptimizerRunner },
) {
  const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

  app.get<{ Params: { id: string } }>('/api/issues/:id/remediations', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!can(req.user, 'manage_issues')) return reply.code(403).send({ error: 'Only issue managers can inspect remediations' });
    const { rows: [issue] } = await db.query<{
      id: string; work_id: string; kind: string; message: string; status: string; file_id: string | null; path: string | null; facts: Record<string, unknown> | null;
    }>(
      `select i.id, i.work_id, i.kind, i.message, i.status, i.file_id, f.path, f.facts
       from issue i left join file f on f.id = i.file_id
       where i.id = $1`,
      [req.params.id],
    );
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });

    const { rows: [recentGrab] } = await db.query<{ id: string }>(
      `select id from grab where work_id = $1 order by updated_at desc limit 1`,
      [issue.work_id],
    );

    const fixes = recommendedFixesForIssue({
      kind: issue.kind,
      message: issue.message,
      hasFile: Boolean(issue.file_id && issue.path),
      filePath: issue.path,
      facts: issue.facts,
    });

    return {
      issueId: issue.id,
      workId: issue.work_id,
      status: issue.status,
      recentGrabId: recentGrab?.id ?? null,
      fixes,
    };
  });

  app.post<{
    Params: { id: string };
    Body: { action: RemediationActionId; resolveNow?: boolean };
  }>('/api/issues/:id/remediate', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { enum: ['fetch-subtitles', 'optimize-direct-play', 'check-integrity', 'replace-release'] },
          resolveNow: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'manage_issues')) return reply.code(403).send({ error: 'Only issue managers can remediate issues' });
    const { rows: [issue] } = await db.query<{
      id: string; work_id: string; user_id: string | null; kind: string; message: string; status: string;
      file_id: string | null; path: string | null; release_title: string | null; facts: Record<string, unknown> | null; root: string | null; title: string;
    }>(
      `select i.id, i.work_id, i.user_id, i.kind, i.message, i.status, i.file_id,
              f.path, f.release_title, f.facts, r.path as root, w.title
       from issue i
       join work w on w.id = i.work_id
       left join file f on f.id = i.file_id
       left join root_folder r on r.id = w.root_folder_id
       where i.id = $1`,
      [req.params.id],
    );
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });

    const actorId = req.user?.id ?? null;
    const action = req.body.action;
    let summary = '';
    let resolved = false;
    let detail: Record<string, unknown> = {};

    if (action === 'fetch-subtitles') {
      const subRes = await fetchMissingSubtitles(db, f, { workId: issue.work_id, force: true, limit: 10, agg });
      summary = subRes.downloaded > 0
        ? `[Auto-Fix] Downloaded ${subRes.downloaded} subtitle file(s) for ${issue.title}.`
        : `[Auto-Fix] Searched subtitle providers (${subRes.scanned} file(s) checked); no new subtitles downloaded.`;
      detail = subRes;
      resolved = req.body.resolveNow ?? subRes.downloaded > 0;
    } else if (action === 'optimize-direct-play') {
      if (!issue.file_id || !issue.path) return reply.code(400).send({ error: 'No media file is linked to this issue' });
      const recommended = recommendedFixesForIssue({
        kind: issue.kind,
        message: issue.message,
        hasFile: true,
        filePath: issue.path,
        facts: issue.facts,
      }).find((x) => x.action === 'optimize-direct-play');
      const optAction = recommended?.optimizerAction ?? 'add-compat-audio';
      const optRes = await optimizeMediaFile(db, issue.file_id, optAction, { runner: optimizerRunner, fetch: f });
      summary = `[Auto-Fix] Ran Direct-Play optimizer (${optAction}): ${optRes.detail}`;
      detail = optRes;
      resolved = req.body.resolveNow ?? true;
    } else if (action === 'check-integrity') {
      if (!issue.file_id || !issue.path) return reply.code(400).send({ error: 'No media file is linked to this issue' });
      const chk = await checkFileIntegrity(db, issue.file_id, optimizerRunner);
      summary = chk.ok
        ? `[Auto-Fix] Integrity check passed (${chk.detail}).`
        : `[Auto-Fix] Integrity check FAILED (${chk.error ?? chk.detail}) — recommend replacing release.`;
      detail = chk;
      resolved = Boolean(req.body.resolveNow && chk.ok);
    } else if (action === 'replace-release') {
      if (!issue.file_id || !issue.path) return reply.code(400).send({ error: 'No media file is linked to this issue' });
      if (issue.release_title) {
        await addToBlocklist(db, {
          workId: issue.work_id,
          title: issue.release_title,
          qualityLabel: qualityLabel(parse(issue.release_title)),
          reasonCode: 'issue-autofix',
          reason: 'Replaced via Issue Auto-Fix',
        });
      }
      const bin = await recycle(db, issue.path, issue.root);
      await db.query(`delete from file where id = $1`, [issue.file_id]);
      await logActivity(db, {
        kind: 'replaced',
        workId: issue.work_id,
        message: `Issue Auto-Fix moved ${basename(issue.path)} to recycle bin and queued replacement search`,
        undo: { action: 'restore-file', from: bin, to: issue.path },
      });
      await enqueue(db, 'search-work', { workId: issue.work_id, manual: true }, { dedupeKey: `search-work:${issue.work_id}:issue:${issue.id}` });
      summary = `[Auto-Fix] Replacement search queued for ${issue.title} (blocklisted previous copy; will auto-resolve on import).`;
      detail = { recycledTo: bin, queuedSearch: true };
      resolved = Boolean(req.body.resolveNow);
    }

    await db.query(`insert into issue_comment (issue_id, user_id, message) values ($1, $2, $3)`, [issue.id, actorId, summary]);
    if (resolved) {
      await db.query(`update issue set status = 'resolved', resolved_at = now() where id = $1`, [issue.id]);
      await sendNotification(db, { type: 'issue.resolved', workId: issue.work_id, userId: issue.user_id ?? undefined, message: summary }, f).catch(() => undefined);
    }
    publish('activity', { kind: 'issue-remediated', issueId: issue.id, action, resolved });
    return { ok: true, issueId: issue.id, action, resolved, summary, detail };
  });
}
