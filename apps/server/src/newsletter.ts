// Rich Weekly Household Newsletter & Digest Studio (Tautulli Newsletter replacement):
// Generates responsive HTML emails (multipart/alternative via SMTP) and rich text digests for Discord/Telegram/Webhooks,
// complete with poster cards, ratings, synopses, "Leaving Soon" last-chance warnings, direct Play URLs, and per-user rating-cap filtering.
import { escapeHtml, notify, sendMail, type ChannelConfig } from '@muse/notify';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { playUrlFor } from './routes-mediaserver.ts';
import { allowedRatings } from './routes-people.ts';

export type NewsletterConfig = {
  enabled: boolean;
  title: string;
  lookbackDays: number;
  frequencyDays: number;
  includeMovies: boolean;
  includeShows: boolean;
  includeMusic: boolean;
  includeLeavingSoon: boolean;
  maxItemsPerSection: number;
  respectRatingCaps: boolean;
  accentColor: string;
  publicUrl: string;
};

export const DEFAULT_NEWSLETTER_CONFIG: NewsletterConfig = {
  enabled: true,
  title: 'This Week on Muse 360',
  lookbackDays: 7,
  frequencyDays: 7,
  includeMovies: true,
  includeShows: true,
  includeMusic: true,
  includeLeavingSoon: true,
  maxItemsPerSection: 12,
  respectRatingCaps: true,
  accentColor: '#e5a00d',
  publicUrl: '',
};

export type NewsletterItem = {
  workId: string;
  kind: 'movie' | 'series' | 'album';
  title: string;
  year: number | null;
  artistName?: string | null;
  episodeCount?: number;
  certification: string | null;
  rating: number | null;
  overview: string | null;
  posterUrl: string | null;
  playUrl: string | null;
  addedAt: string;
};

export type LeavingSoonItem = {
  workId: string;
  title: string;
  year: number | null;
  kind: string;
  daysLeft: number;
  posterUrl: string | null;
  playUrl: string | null;
};

export type NewsletterPayload = {
  subject: string;
  generatedAt: string;
  ratingCap: string | null;
  itemCount: number;
  movies: NewsletterItem[];
  shows: NewsletterItem[];
  albums: NewsletterItem[];
  leavingSoon: LeavingSoonItem[];
};

const TMDB_IMG_W342 = 'https://image.tmdb.org/t/p/w342';
const SAFE_HEX = /^#[0-9a-fA-F]{6}$/;

function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  } catch {
    return null;
  }
  return null;
}

export async function getNewsletterConfig(db: pg.Pool): Promise<NewsletterConfig> {
  const saved = (await getSetting<Partial<NewsletterConfig>>(db, 'newsletter.config')) ?? {};
  const accent = typeof saved.accentColor === 'string' && SAFE_HEX.test(saved.accentColor)
    ? saved.accentColor
    : DEFAULT_NEWSLETTER_CONFIG.accentColor;
  return {
    ...DEFAULT_NEWSLETTER_CONFIG,
    ...saved,
    accentColor: accent,
    title: (saved.title ?? DEFAULT_NEWSLETTER_CONFIG.title).trim() || DEFAULT_NEWSLETTER_CONFIG.title,
    publicUrl: (saved.publicUrl ?? '').trim().replace(/\/+$/, ''),
  };
}

async function playUrlMap(db: pg.Pool, workIds: string[]): Promise<Map<string, string>> {
  if (!workIds.length) return new Map();
  const { rows } = await db.query<{
    work_id: string;
    kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic';
    settings: { url: string; token: string; machineId?: string };
    key: string;
  }>(
    `select distinct on (m.work_id) m.work_id, s.kind, s.settings, m.key
     from media_item m join media_server s on s.id = m.server_id
     where m.work_id = any ($1::uuid[])
     order by m.work_id, m.seen_at desc`,
    [workIds],
  );
  const out = new Map<string, string>();
  for (const r of rows) {
    const u = playUrlFor(r, r.key);
    if (u) out.set(r.work_id, u);
  }
  return out;
}

export async function buildNewsletterPayload(
  db: pg.Pool,
  cfg: NewsletterConfig,
  opts: { ratingCap?: string | null; libraries?: string[] | null } = {},
): Promise<NewsletterPayload> {
  const ratingCap = cfg.respectRatingCaps ? (opts.ratingCap ?? null) : null;
  const allowed = allowedRatings(ratingCap);
  // The libraries the recipient is limited to (null: all). A title in no library is left out for them, as everywhere else.
  const libraries = opts.libraries ?? null;
  const inLibraries = (p: string) => `(${p}::text[] is null or exists (select 1 from root_folder rf where rf.id = w.root_folder_id and rf.library_id::text = any (${p}::text[])))`;

  const [recentRes, leavingRes] = await Promise.all([
    db.query<{
      workId: string;
      kind: 'movie' | 'series' | 'album';
      title: string;
      year: number | null;
      artistName: string | null;
      files: number;
      certification: string | null;
      rating: number | null;
      overview: string | null;
      posterPath: string | null;
      importedAt: Date;
    }>(
      `select w.id as "workId", w.kind, w.title, w.year,
              w.metadata->>'artistName' as "artistName",
              count(f.id)::int as files,
              coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as certification,
              (s.payload->>'vote_average')::float8 as rating,
              s.payload->>'overview' as overview,
              coalesce(s.payload->>'poster_path', w.metadata->>'poster_path', w.metadata->>'coverUrl') as "posterPath",
              max(f.imported_at) as "importedAt"
       from file f
       join work w on w.id = f.work_id
       left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
       where f.imported_at > now() - make_interval(days => $1)
         and w.kind in ('movie', 'series', 'album')
         and (
           $2::text[] is null
           or w.kind = 'album'
           or coalesce(tmdb_certification(s.payload), w.metadata->>'certification') = any ($2::text[])
         )
         and ${inLibraries('$3')}
       group by w.id, s.payload
       order by max(f.imported_at) desc
       limit 120`,
      [cfg.lookbackDays, allowed, libraries],
    ),
    cfg.includeLeavingSoon
      ? db.query<{
          workId: string;
          title: string;
          year: number | null;
          kind: string;
          expiresAt: Date;
          posterPath: string | null;
        }>(
          `select w.id as "workId", w.title, w.year, w.kind, ri.expires_at as "expiresAt",
                  coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath"
           from retention_item ri
           join work w on w.id = ri.work_id
           left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
           left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
           where ri.status = 'queued'
             and ($1::text[] is null or coalesce(tmdb_certification(s.payload), w.metadata->>'certification') = any ($1::text[]))
             and ${inLibraries('$3')}
           order by ri.expires_at asc
           limit $2`,
          [allowed, cfg.maxItemsPerSection, libraries],
        )
      : Promise.resolve({ rows: [] as { workId: string; title: string; year: number | null; kind: string; expiresAt: Date; posterPath: string | null }[] }),
  ]);

  const allWorkIds = [...new Set([...recentRes.rows.map((r) => r.workId), ...leavingRes.rows.map((r) => r.workId)])];
  const playUrls = await playUrlMap(db, allWorkIds);

  const posterFor = (raw: string | null): string | null => {
    if (!raw) return null;
    if (/^https?:\/\//i.test(raw)) return safeUrl(raw);
    if (raw.startsWith('/')) return `${TMDB_IMG_W342}${raw}`;
    return null;
  };

  const toItem = (r: (typeof recentRes.rows)[number]): NewsletterItem => ({
    workId: r.workId,
    kind: r.kind,
    title: r.title,
    year: r.year,
    artistName: r.artistName,
    episodeCount: r.kind === 'series' ? r.files : undefined,
    certification: r.certification,
    rating: r.rating ? Number(r.rating.toFixed(1)) : null,
    overview: r.overview ? r.overview.slice(0, 180) : null,
    posterUrl: posterFor(r.posterPath),
    playUrl: playUrls.get(r.workId) ?? (cfg.publicUrl ? `${cfg.publicUrl}/work/${r.workId}` : null),
    addedAt: r.importedAt.toISOString(),
  });

  const movies = cfg.includeMovies ? recentRes.rows.filter((r) => r.kind === 'movie').slice(0, cfg.maxItemsPerSection).map(toItem) : [];
  const shows = cfg.includeShows ? recentRes.rows.filter((r) => r.kind === 'series').slice(0, cfg.maxItemsPerSection).map(toItem) : [];
  const albums = cfg.includeMusic ? recentRes.rows.filter((r) => r.kind === 'album').slice(0, cfg.maxItemsPerSection).map(toItem) : [];
  const leavingSoon: LeavingSoonItem[] = leavingRes.rows.map((r) => ({
    workId: r.workId,
    title: r.title,
    year: r.year,
    kind: r.kind,
    daysLeft: Math.max(0, Math.ceil((r.expiresAt.getTime() - Date.now()) / 86_400_000)),
    posterUrl: posterFor(r.posterPath),
    playUrl: playUrls.get(r.workId) ?? (cfg.publicUrl ? `${cfg.publicUrl}/work/${r.workId}` : null),
  }));

  const itemCount = movies.length + shows.length + albums.length + leavingSoon.length;
  const parts = [
    movies.length && `${movies.length} ${movies.length === 1 ? 'movie' : 'movies'}`,
    shows.length && `${shows.length} ${shows.length === 1 ? 'show' : 'shows'}`,
    albums.length && `${albums.length} ${albums.length === 1 ? 'album' : 'albums'}`,
  ].filter(Boolean);

  return {
    subject: parts.length ? `${cfg.title}: ${parts.join(', ')}` : cfg.title,
    generatedAt: new Date().toISOString(),
    ratingCap,
    itemCount,
    movies,
    shows,
    albums,
    leavingSoon,
  };
}

/** Renders a clean, dark-mode, XSS-escaped responsive HTML newsletter ready for email clients or in-app preview. */
export function renderNewsletterHtml(data: NewsletterPayload, cfg: NewsletterConfig): string {
  const accent = SAFE_HEX.test(cfg.accentColor) ? cfg.accentColor : DEFAULT_NEWSLETTER_CONFIG.accentColor;

  const renderSection = (heading: string, items: NewsletterItem[]) => {
    if (!items.length) return '';
    const cards = items
      .map((item) => {
        const meta = [
          item.year ? String(item.year) : null,
          item.artistName || null,
          item.episodeCount && item.episodeCount > 1 ? `${item.episodeCount} episodes` : null,
          item.certification || null,
          item.rating ? `★ ${item.rating}` : null,
        ].filter(Boolean).join(' · ');
        const playLink = safeUrl(item.playUrl);
        const poster = safeUrl(item.posterUrl);
        return `
          <tr>
            <td style="padding:12px 0;border-bottom:1px solid #262932;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  ${poster ? `<td width="76" valign="top" style="padding-right:14px;"><img src="${escapeHtml(poster)}" alt="" width="68" style="border-radius:6px;display:block;" /></td>` : ''}
                  <td valign="top">
                    <div style="font-size:16px;font-weight:700;color:#f5f7fa;">${escapeHtml(item.title)}</div>
                    ${meta ? `<div style="font-size:12px;color:#9aa3b2;margin-top:2px;">${escapeHtml(meta)}</div>` : ''}
                    ${item.overview ? `<div style="font-size:13px;color:#c7cdd8;margin-top:6px;line-height:1.45;">${escapeHtml(item.overview)}</div>` : ''}
                    ${playLink ? `<div style="margin-top:8px;"><a href="${escapeHtml(playLink)}" style="display:inline-block;padding:6px 12px;border-radius:999px;background:${accent};color:#111318;font-weight:700;font-size:12px;text-decoration:none;">Play now</a></div>` : ''}
                  </td>
                </tr>
              </table>
            </td>
          </tr>`;
      })
      .join('');
    return `
      <h2 style="font-size:14px;text-transform:uppercase;letter-spacing:0.08em;color:${accent};margin:24px 0 8px;">${escapeHtml(heading)}</h2>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${cards}</table>`;
  };

  const leavingHtml = data.leavingSoon.length
    ? `
      <h2 style="font-size:14px;text-transform:uppercase;letter-spacing:0.08em;color:#f87171;margin:24px 0 8px;">Leaving Soon — Last Chance</h2>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
        ${data.leavingSoon.map((l) => `
          <tr>
            <td style="padding:8px 0;border-bottom:1px solid #262932;color:#f5f7fa;font-size:14px;">
              <strong>${escapeHtml(l.title)}</strong>${l.year ? ` (${l.year})` : ''}
              <span style="color:#f87171;font-size:12px;"> · ${l.daysLeft === 0 ? 'leaving today' : `${l.daysLeft}d left`}</span>
            </td>
          </tr>`).join('')}
      </table>`
    : '';

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(data.subject)}</title></head>
<body style="margin:0;padding:24px;background:#0e1015;color:#f5f7fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:0 auto;background:#161922;border-radius:14px;border:1px solid #262932;overflow:hidden;">
    <tr>
      <td style="padding:24px 28px;border-bottom:1px solid #262932;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:${accent};font-weight:700;">Muse 360 · Household Digest</div>
        <h1 style="margin:6px 0 0;font-size:24px;color:#ffffff;">${escapeHtml(cfg.title)}</h1>
        ${data.ratingCap ? `<div style="margin-top:6px;font-size:12px;color:#9aa3b2;">Filtered for ratings up to ${escapeHtml(data.ratingCap)}</div>` : ''}
      </td>
    </tr>
    <tr>
      <td style="padding:12px 28px 28px;">
        ${data.itemCount === 0 ? '<p style="color:#9aa3b2;">Nothing new arrived in the selected window.</p>' : ''}
        ${renderSection('New Movies', data.movies)}
        ${renderSection('New TV Shows', data.shows)}
        ${renderSection('New Music', data.albums)}
        ${leavingHtml}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** Renders a clean plain-text / Markdown digest for Discord, Telegram, Slack, and email text fallback. */
export function renderNewsletterText(data: NewsletterPayload, cfg: NewsletterConfig): string {
  const lines: string[] = [cfg.title];
  if (data.ratingCap) lines.push(`(Filtered up to ${data.ratingCap})`);
  const pushSection = (label: string, items: NewsletterItem[]) => {
    if (!items.length) return;
    lines.push('', `${label}:`);
    for (const i of items) {
      const extra = [i.year, i.artistName, i.episodeCount && i.episodeCount > 1 ? `${i.episodeCount} eps` : null, i.rating ? `★${i.rating}` : null]
        .filter(Boolean)
        .join(' · ');
      lines.push(`• ${i.title}${extra ? ` (${extra})` : ''}${i.playUrl ? ` — ${i.playUrl}` : ''}`);
    }
  };
  pushSection('New Movies', data.movies);
  pushSection('New TV Shows', data.shows);
  pushSection('New Music', data.albums);
  if (data.leavingSoon.length) {
    lines.push('', 'Leaving Soon:');
    for (const l of data.leavingSoon) {
      lines.push(`• ${l.title}${l.year ? ` (${l.year})` : ''} — ${l.daysLeft === 0 ? 'leaving today' : `${l.daysLeft}d left`}`);
    }
  }
  return lines.join('\n');
}

export async function sendNewsletterDigest(
  db: pg.Pool,
  opts: { force?: boolean; fetch?: typeof fetch } = {},
): Promise<{ sent: number; skippedReason?: string; itemCount: number; subject: string }> {
  const cfg = await getNewsletterConfig(db);
  if (!opts.force && !cfg.enabled) {
    return { sent: 0, skippedReason: 'Newsletter digest is disabled', itemCount: 0, subject: cfg.title };
  }
  if (!opts.force) {
    const last = (await getSetting<number>(db, 'digest.lastSent')) ?? 0;
    const minGapMs = Math.max(1, cfg.frequencyDays - 0.5) * 86_400_000;
    if (Date.now() - last < minGapMs) {
      return { sent: 0, skippedReason: 'Digest frequency interval not reached yet', itemCount: 0, subject: cfg.title };
    }
  }

  const { rows: channels } = await db.query<{
    id: string; name: string; kind: string; config: ChannelConfig; user_id: string | null; rating_cap: string | null; libraries: string[] | null;
  }>(
    `select c.id, c.name, c.kind, c.config, c.user_id, u.rating_cap,
            case when u.library_access = 'selected' and not ('admin' = any (u.roles))
                 then coalesce((select array_agg(ul.library_id::text order by ul.library_id) from user_library ul where ul.user_id = u.id), '{}') end as libraries
     from notification_channel c
     left join app_user u on u.id = c.user_id
     where c.enabled and 'media.digest' = any (c.event_types)`,
  );

  const defaultPayload = await buildNewsletterPayload(db, cfg, { ratingCap: null });
  if (!defaultPayload.itemCount && !opts.force) {
    return { sent: 0, skippedReason: 'No new or leaving-soon items in window', itemCount: 0, subject: defaultPayload.subject };
  }
  if (!channels.length) {
    await db.query(
      `insert into newsletter_log (recipient_count, item_count, subject, status, detail) values (0, $1, $2, 'skipped', 'No enabled notification channels subscribed to media.digest')`,
      [defaultPayload.itemCount, defaultPayload.subject],
    );
    return { sent: 0, skippedReason: 'No enabled notification channels subscribed to media.digest', itemCount: defaultPayload.itemCount, subject: defaultPayload.subject };
  }

  const payloadCache = new Map<string, NewsletterPayload>([['', defaultPayload]]);
  let sent = 0;
  const errors: string[] = [];

  for (const ch of channels) {
    const capKey = cfg.respectRatingCaps && ch.rating_cap ? ch.rating_cap.toUpperCase() : '';
    // Library limits always apply (they are access, not a preference like respectRatingCaps).
    const cacheKey = ch.libraries ? `${capKey}|${ch.libraries.join(',')}` : capKey;
    let payload = payloadCache.get(cacheKey);
    if (!payload) {
      payload = await buildNewsletterPayload(db, cfg, { ratingCap: capKey || null, libraries: ch.libraries });
      payloadCache.set(cacheKey, payload);
    }
    if (!payload.itemCount && !opts.force) continue;

    const text = renderNewsletterText(payload, cfg);
    const html = renderNewsletterHtml(payload, cfg);
    try {
      if (ch.config.type === 'email') {
        const { type: _t, ...smtp } = ch.config;
        await sendMail({ ...smtp, subject: payload.subject, text, html });
      } else {
        await notify(
          ch.config,
          {
            type: 'media.digest',
            title: payload.subject,
            message: text,
            url: cfg.publicUrl || undefined,
            imageUrl: payload.movies[0]?.posterUrl ?? payload.shows[0]?.posterUrl ?? undefined,
          },
          undefined,
          { fetch: opts.fetch },
        );
      }
      sent++;
    } catch (err) {
      errors.push(`${ch.name}: ${(err as Error).message}`);
    }
  }

  const status = sent > 0 && !errors.length ? 'sent' : sent > 0 ? 'partial' : 'failed';
  await db.query(
    `insert into newsletter_log (recipient_count, item_count, subject, status, detail) values ($1, $2, $3, $4, $5)`,
    [sent, defaultPayload.itemCount, defaultPayload.subject, status, errors.length ? errors.join('; ').slice(0, 500) : null],
  );
  if (sent > 0) {
    await setSetting(db, 'digest.lastSent', Date.now());
    await logActivity(db, { kind: 'newsletter', message: `Sent household newsletter "${defaultPayload.subject}" to ${sent} channel(s)` });
  }
  return { sent, itemCount: defaultPayload.itemCount, subject: defaultPayload.subject, ...(errors.length ? { skippedReason: errors.join('; ') } : {}) };
}

export function newsletterRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  app.get('/api/newsletter/config', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage newsletters' });
    const [config, logsRes] = await Promise.all([
      getNewsletterConfig(db),
      db.query<{ id: number; sentAt: Date; recipientCount: number; itemCount: number; subject: string; status: string; detail: string | null }>(
        `select id, sent_at as "sentAt", recipient_count as "recipientCount", item_count as "itemCount", subject, status, detail
         from newsletter_log order by id desc limit 12`,
      ),
    ]);
    return {
      config,
      history: logsRes.rows.map((r) => ({ ...r, sentAt: r.sentAt.toISOString() })),
    };
  });

  app.put<{ Body: Partial<NewsletterConfig> }>('/api/newsletter/config', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          title: { type: 'string', minLength: 1, maxLength: 120 },
          lookbackDays: { type: 'integer', minimum: 1, maximum: 30 },
          frequencyDays: { type: 'integer', minimum: 1, maximum: 30 },
          includeMovies: { type: 'boolean' },
          includeShows: { type: 'boolean' },
          includeMusic: { type: 'boolean' },
          includeLeavingSoon: { type: 'boolean' },
          maxItemsPerSection: { type: 'integer', minimum: 1, maximum: 30 },
          respectRatingCaps: { type: 'boolean' },
          accentColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
          publicUrl: { type: 'string', maxLength: 300 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure newsletters' });
    const cur = await getNewsletterConfig(db);
    const next: NewsletterConfig = {
      ...cur,
      ...req.body,
      title: (req.body.title ?? cur.title).trim() || cur.title,
      publicUrl: (req.body.publicUrl ?? cur.publicUrl).trim().replace(/\/+$/, ''),
    };
    await setSetting(db, 'newsletter.config', next);
    return next;
  });

  app.get<{ Querystring: { ratingCap?: string } }>('/api/newsletter/preview', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { ratingCap: { type: 'string', maxLength: 12 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can preview newsletters' });
    const cfg = await getNewsletterConfig(db);
    const payload = await buildNewsletterPayload(db, cfg, { ratingCap: req.query.ratingCap?.trim() || null });
    return {
      ...payload,
      html: renderNewsletterHtml(payload, cfg),
      text: renderNewsletterText(payload, cfg),
    };
  });

  app.post<{ Body?: { force?: boolean } }>('/api/newsletter/send', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { force: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can send newsletters' });
    return sendNewsletterDigest(db, { force: req.body?.force ?? true, fetch: f });
  });
}
