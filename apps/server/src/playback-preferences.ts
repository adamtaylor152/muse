// Each person's own playback choices: languages, subtitles, quality, what to skip. Theirs to set, on every client.
//   - GET/PATCH /api/me/playback-preferences[?device=<id>]: the account's choices, and what one device overrides
//   - preferencesFor(db, userId, device): the choices that apply (defaults, then the account's, then the device's)
//   - pickAudio / pickSubtitle(streams, prefs, …): the tracks those choices select in a file
// These are preferences, not limits: what an admin allows is playback-policy.ts, and it always wins.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { FileStream } from './streams.ts';

const SEGMENT = ['off', 'ask', 'auto'] as const;
export type Preferences = {
  /** Preferred audio language (ISO 639 code, as files carry it: "en", "eng", "fr"); null = the file's own default track. */
  audioLanguage: string | null;
  /** Preferred subtitle language; null = follow the audio (forced: the audio that plays; always: the preferred audio language, else any). */
  subtitleLanguage: string | null;
  /** off: none. forced: only the parts in another language. always: full subtitles whenever the file has them. */
  subtitleMode: 'off' | 'forced' | 'always';
  /** auto: draw subtitles into the picture when the device cannot show their format. never: leave them out instead of converting. */
  subtitleBurnIn: 'auto' | 'never';
  subtitleSize: 'small' | 'medium' | 'large';
  subtitleColor: 'white' | 'yellow';
  subtitleBackground: 'none' | 'shadow' | 'box';
  /** Highest quality wanted at home and away, in kbps; null = the file as it is. */
  homeQualityKbps: number | null;
  remoteQualityKbps: number | null;
  autoPlayNext: boolean;
  skipBackSeconds: number;
  skipForwardSeconds: number;
  /** What to do at each kind of segment: nothing, offer a button, or skip it. */
  skipIntro: typeof SEGMENT[number];
  skipCredits: typeof SEGMENT[number];
  skipRecap: typeof SEGMENT[number];
  skipPreview: typeof SEGMENT[number];
};

export const DEFAULT_PREFERENCES: Preferences = {
  audioLanguage: null, subtitleLanguage: null, subtitleMode: 'forced', subtitleBurnIn: 'auto',
  subtitleSize: 'medium', subtitleColor: 'white', subtitleBackground: 'shadow',
  homeQualityKbps: null, remoteQualityKbps: null, autoPlayNext: true, skipBackSeconds: 10, skipForwardSeconds: 30,
  skipIntro: 'ask', skipCredits: 'ask', skipRecap: 'ask', skipPreview: 'off',
};

const oneOf = (...values: readonly string[]) => (v: unknown) => typeof v === 'string' && values.includes(v);
const whole = (min: number, max: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const language = (v: unknown) => typeof v === 'string' && /^[a-z]{2,3}$/.test(v) && v !== 'und'; // "und" is how files say "unknown"
// What each choice accepts. null is always accepted: it removes the choice (back to the account's, or the default).
const VALID: Record<keyof Preferences, [(v: unknown) => boolean, string]> = {
  audioLanguage: [language, 'a language code such as "en" or "fra"'],
  subtitleLanguage: [language, 'a language code such as "en" or "fra"'],
  subtitleMode: [oneOf('off', 'forced', 'always'), '"off", "forced" or "always"'],
  subtitleBurnIn: [oneOf('auto', 'never'), '"auto" or "never"'],
  subtitleSize: [oneOf('small', 'medium', 'large'), '"small", "medium" or "large"'],
  subtitleColor: [oneOf('white', 'yellow'), '"white" or "yellow"'],
  subtitleBackground: [oneOf('none', 'shadow', 'box'), '"none", "shadow" or "box"'],
  homeQualityKbps: [whole(200, 1_000_000), 'a whole number of kbps from 200'],
  remoteQualityKbps: [whole(200, 1_000_000), 'a whole number of kbps from 200'],
  autoPlayNext: [(v) => typeof v === 'boolean', 'true or false'],
  skipBackSeconds: [whole(5, 120), 'a whole number of seconds from 5 to 120'],
  skipForwardSeconds: [whole(5, 120), 'a whole number of seconds from 5 to 120'],
  skipIntro: [oneOf(...SEGMENT), '"off", "ask" or "auto"'],
  skipCredits: [oneOf(...SEGMENT), '"off", "ask" or "auto"'],
  skipRecap: [oneOf(...SEGMENT), '"off", "ask" or "auto"'],
  skipPreview: [oneOf(...SEGMENT), '"off", "ask" or "auto"'],
};

/** Checks choices a client sent: the clean value (null = remove that choice), or why they were refused. Nothing is dropped or converted. */
export function cleanPreferences(input: unknown): Record<string, unknown> | string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Send the choices to change as an object';
  for (const [k, v] of Object.entries(input)) {
    const rule = VALID[k as keyof Preferences];
    if (!rule || !Object.hasOwn(VALID, k)) return `Unknown preference: ${k}`;
    if (v !== null && !rule[0](v)) return `${k} must be ${rule[1]}, or null`;
  }
  return input as Record<string, unknown>;
}

/** A device's own name for itself, as it sends with playback sessions (the same limits as there). */
export const DEVICE = { type: 'string', minLength: 1, maxLength: 120, pattern: '^[^\\u0000-\\u001f\\u007f]+$' } as const; // no control characters; written out here because importing auth.ts's pattern makes an import cycle
const MAX_DEVICES = 50;

type Stored = Partial<Preferences>;
async function stored(db: pg.Pool, userId: string, device: string | undefined): Promise<{ account: Stored; device: Stored }> {
  const { rows } = await db.query<{ device: string; prefs: Stored }>(
    `select device, prefs from playback_preference where user_id = $1 and device in ('', $2)`, [userId, device ?? '']);
  return { account: rows.find((r) => r.device === '')?.prefs ?? {}, device: (device && rows.find((r) => r.device === device)?.prefs) || {} };
}

/** The choices that apply to this person on this device. No user (setup mode): the defaults. */
export async function preferencesFor(db: pg.Pool, userId: string | undefined, device?: string): Promise<Preferences> {
  if (!userId) return DEFAULT_PREFERENCES;
  const s = await stored(db, userId, device);
  return { ...DEFAULT_PREFERENCES, ...s.account, ...s.device };
}

// "en" and "eng" are one language: compare the two-letter form where a three-letter code has one.
const SHORT: Record<string, string> = {
  eng: 'en', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', spa: 'es', ita: 'it', por: 'pt', nld: 'nl', dut: 'nl', jpn: 'ja', kor: 'ko', zho: 'zh', chi: 'zh', rus: 'ru',
  swe: 'sv', nor: 'no', nob: 'nb', nno: 'nn', dan: 'da', fin: 'fi', pol: 'pl', tur: 'tr', ara: 'ar', hin: 'hi', heb: 'he', ell: 'el', gre: 'el', ces: 'cs', cze: 'cs',
  hun: 'hu', ukr: 'uk', tha: 'th', vie: 'vi', ind: 'id', ron: 'ro', rum: 'ro', fas: 'fa', per: 'fa', cat: 'ca', bul: 'bg', hrv: 'hr', srp: 'sr', slk: 'sk', slo: 'sk',
  slv: 'sl', msa: 'ms', may: 'ms', isl: 'is', ice: 'is', est: 'et', lav: 'lv', lit: 'lt', ben: 'bn', tam: 'ta', tel: 'te', urd: 'ur', fil: 'tl', tgl: 'tl',
};
// A region is not told apart ("pt-BR" is "pt"). ponytail: one language per code; add regions when a file's tracks need them.
const lang = (l: string | null | undefined) => { const x = (l ?? '').toLowerCase().split(/[-_]/)[0]!; return SHORT[x] ?? x; };
const speaks = (s: FileStream, wanted: string | null | undefined) => !!wanted && !!s.language && lang(s.language) === lang(wanted);

/** The audio track the preferred language selects, or null (no preference, or the file has none in it). */
export const pickAudio = (streams: FileStream[], prefs: Preferences): number | null =>
  streams.find((s) => s.kind === 'audio' && speaks(s, prefs.audioLanguage))?.idx ?? null;

/**
 * The subtitle track these choices select, given the audio that will play, or null for none. A choice the file
 * cannot meet selects nothing rather than something else. Text tracks come first; a picture-based track (PGS,
 * VobSub) is chosen only when burning in is allowed. Only tracks inside the file: subtitle files beside it are not looked at.
 */
export function pickSubtitle(streams: FileStream[], prefs: Preferences, playingAudioIdx: number | null): number | null {
  if (prefs.subtitleMode === 'off') return null;
  const playing = streams.find((s) => s.kind === 'audio' && s.idx === playingAudioIdx);
  const subs = streams.filter((s) => s.kind === 'subtitle' && (s.isText || prefs.subtitleBurnIn === 'auto')).sort((a, b) => Number(b.isText) - Number(a.isText));
  if (prefs.subtitleMode === 'forced') {
    // Forced subtitles go with the audio being heard, unless a subtitle language was chosen. Audio in an unknown language: none.
    const wanted = prefs.subtitleLanguage ?? playing?.language;
    return subs.find((s) => s.isForced && speaks(s, wanted))?.idx ?? null;
  }
  const wanted = prefs.subtitleLanguage ?? prefs.audioLanguage;
  const full = subs.filter((s) => !s.isForced && (!wanted || speaks(s, wanted)));
  return (full.find((s) => !s.isHearingImpaired) ?? full[0])?.idx ?? null;
}

export function playbackPreferenceRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const query = { type: 'object', additionalProperties: false, properties: { device: DEVICE } } as const;
  const answer = async (userId: string, device: string | undefined) => {
    const s = await stored(db, userId, device);
    return { preferences: { ...DEFAULT_PREFERENCES, ...s.account, ...s.device }, account: s.account, device: device ? s.device : null, defaults: DEFAULT_PREFERENCES };
  };

  /** The caller's playback choices. `preferences` is what applies (with `?device=`, on that device); `account` and `device` are what each has set. */
  app.get<{ Querystring: { device?: string } }>('/api/me/playback-preferences', { schema: { querystring: query } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return answer(req.user.id, req.query.device);
  });

  /** Change some choices: for the account, or with `?device=` for that device only. null removes a choice. */
  app.patch<{ Querystring: { device?: string }; Body: object }>('/api/me/playback-preferences', { schema: { querystring: query, body: { type: 'object' } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const change = cleanPreferences(req.body);
    if (typeof change === 'string') return reply.code(400).send({ error: change });
    const device = req.query.device ?? '';
    if (device) {
      // ponytail: counted, then written. Requests racing each other can overshoot by a few small rows; lock per person if that ever matters.
      // Only a device not kept yet is turned away, so one already kept can always be changed or cleared.
      const { rows: [n] } = await db.query<{ n: number; known: boolean | null }>(
        `select count(*)::int as n, bool_or(device = $2) as known from playback_preference where user_id = $1 and device <> ''`, [req.user.id, device]);
      if (n!.n >= MAX_DEVICES && !n!.known) return reply.code(400).send({ error: `Choices can be kept for up to ${MAX_DEVICES} devices. Clear one first.` });
    }
    await db.query(
      `insert into playback_preference (user_id, device, prefs) values ($1, $2, jsonb_strip_nulls($3::jsonb))
       on conflict (user_id, device) do update set prefs = jsonb_strip_nulls(playback_preference.prefs || $3::jsonb), updated_at = now()`,
      [req.user.id, device, JSON.stringify(change)]);
    // A device with nothing of its own left is forgotten.
    if (device) await db.query(`delete from playback_preference where user_id = $1 and device = $2 and prefs = '{}'`, [req.user.id, device]);
    return answer(req.user.id, req.query.device);
  });
}
