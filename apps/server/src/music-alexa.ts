// Self-Hosted Amazon Alexa Custom Skill (AudioPlayer & PlaybackController) for Muse Music.
// Works directly over the user's own HTTPS Remote Access endpoint (Cloudflare Tunnel, Tailscale Funnel, or Reverse Proxy)
// with zero third-party media relays, full Alexa request signature verification, HMAC-signed MP3/AAC stream URLs,
// persistent per-Echo playback queues, rich voice search (songs, artists, albums, playlists, genres, decades, favorites,
// recently added, most played, live radio, similar mixes, queue-next, likes, add-to-playlist), and automatic scrobbling.
import {
  createHmac,
  randomBytes,
  timingSafeEqual,
  verify as verifyCryptoSig,
  X509Certificate,
} from 'node:crypto';
import { extname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, publish, setSetting } from './jobs.ts';
import { COVER, streamableAudioSql } from './music.ts';
import { streamAudioWithProfile, type TranscodeFormat } from './music-audio.ts';
import { interleaveRadioTracks } from './music-power.ts';
import { relayRemoteAudioStream } from './music-radio.ts';
import { clientIpForRateLimit, createRateLimiter, resolveEffectivePublicUrl, type StoredRemoteAccessMeta } from './music-remote.ts';
import { refreshPlays } from './plays.ts';
import { sealFields } from './secrets.ts';

const SETTINGS_KEY = 'music.alexa.config';
const STREAM_TOKEN_TTL_SEC = 12 * 60 * 60; // 12 hours (re-signed on every AudioPlayer.Play directive)
const MAX_TIMESTAMP_SKEW_SEC = 150; // Amazon Alexa Skills Kit spec: ±150 seconds
const CERT_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_QUEUE_SIZE = 100;
const MAX_ACTIVITY_ROWS = 100;
const MAX_CONSECUTIVE_FAILURES = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AlexaAudioFormat = 'mp3' | 'aac';
export type AlexaBitrateKbps = 128 | 192 | 256 | 320;
export type AlexaLoopMode = 'off' | 'all' | 'one';

export type StoredAlexaConfig = {
  enabled: boolean;
  invocationName: string;
  skillId: string;
  verifySignatures: boolean;
  linkedUserId: string | null;
  audioFormat: AlexaAudioFormat;
  bitrateKbps: AlexaBitrateKbps;
  scrobblePlays: boolean;
  webhookToken: string;
  streamSecret: string;
  updatedAt: string;
};

export type AlexaQueueItem =
  | {
    kind: 'track';
    fileId: string;
    workId: string;
    unitId: string | null;
    title: string;
    artist: string;
    album: string | null;
    year: number | null;
    coverUrl: string | null;
    durationMs: number | null;
    mbid: string | null;
    albumMbid: string | null;
  }
  | {
    kind: 'radio';
    stationId: string;
    title: string;
    artist: string;
    album: string | null;
    streamUrl: string;
    coverUrl: string | null;
  };

export type AlexaSessionState = {
  deviceId: string;
  queue: AlexaQueueItem[];
  originalQueue: AlexaQueueItem[];
  queueIndex: number;
  offsetMs: number;
  shuffle: boolean;
  loopMode: AlexaLoopMode;
  contextLabel: string | null;
  currentToken: string | null;
  enqueuedToken: string | null;
  isPlaying: boolean;
  consecutiveFailures: number;
  updatedAt: string;
};

export type AlexaSlot = {
  name?: string;
  value?: string;
  resolutions?: {
    resolutionsPerAuthority?: Array<{
      status?: { code?: string };
      values?: Array<{ value?: { name?: string; id?: string } }>;
    }>;
  };
};

export type AlexaRequestEnvelope = {
  version?: string;
  session?: {
    new?: boolean;
    sessionId?: string;
    application?: { applicationId?: string };
    user?: { userId?: string };
  };
  context?: {
    System?: {
      application?: { applicationId?: string };
      user?: { userId?: string };
      device?: { deviceId?: string };
    };
    AudioPlayer?: {
      token?: string;
      offsetInMilliseconds?: number;
      playerActivity?: string;
    };
  };
  request: {
    type: string;
    requestId?: string;
    timestamp?: string;
    locale?: string;
    token?: string;
    offsetInMilliseconds?: number;
    error?: { type?: string; message?: string };
    intent?: {
      name: string;
      confirmationStatus?: string;
      slots?: Record<string, AlexaSlot>;
    };
  };
};

export type AlexaStreamTokenPayload = {
  k: 't' | 'r';
  id: string;
  fmt: AlexaAudioFormat;
  br: AlexaBitrateKbps;
  exp: number;
};

type AlexaResponse = {
  version: '1.0';
  response: {
    outputSpeech?: { type: 'PlainText'; text: string };
    reprompt?: { outputSpeech: { type: 'PlainText'; text: string } };
    card?: {
      type: 'Simple' | 'Standard';
      title: string;
      content?: string;
      text?: string;
      image?: { smallImageUrl: string; largeImageUrl: string };
    };
    directives?: Array<Record<string, unknown>>;
    shouldEndSession?: boolean;
  };
};

type RawBodyRequest = FastifyRequest & { rawBody?: Buffer };

// ---------- 1. Security: Cert URL Validation, Alexa Signature Verification, HMAC Stream Tokens ----------

/** Validates Amazon's SignatureCertChainUrl header strictly per Alexa Skills Kit security specification. */
export function validateAlexaCertUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Malformed SignatureCertChainUrl header');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('SignatureCertChainUrl must use HTTPS');
  }
  if (parsed.hostname.toLowerCase() !== 's3.amazonaws.com') {
    throw new Error('SignatureCertChainUrl host must be s3.amazonaws.com');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error('SignatureCertChainUrl port must be 443');
  }
  // URL constructor normalizes `/echo.api/../other` -> `/other`, protecting against path traversal.
  if (!parsed.pathname.startsWith('/echo.api/')) {
    throw new Error('SignatureCertChainUrl path must begin with /echo.api/');
  }
  if (parsed.username || parsed.password) {
    throw new Error('SignatureCertChainUrl must not contain credentials');
  }
  return parsed;
}

const certCache = new Map<string, { certs: X509Certificate[]; expiresAt: number }>();

function parsePemCertificateChain(pem: string): X509Certificate[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map((block) => new X509Certificate(block));
}

function certHasEchoApiSan(cert: X509Certificate): boolean {
  const san = cert.subjectAltName ?? '';
  return san
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .includes('dns:echo-api.amazon.com');
}

export async function verifyAlexaRequestSignature(opts: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  timestamp?: string;
  nowMs?: number;
  maxTimestampSkewSec?: number;
  fetchCert?: (url: string) => Promise<string>;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const nowMs = opts.nowMs ?? Date.now();
  const maxSkew = opts.maxTimestampSkewSec ?? MAX_TIMESTAMP_SKEW_SEC;

  // 1. Request timestamp replay guard (±150s per Alexa spec)
  if (!opts.timestamp) {
    return { ok: false, reason: 'Missing request.timestamp' };
  }
  const tsMs = Date.parse(opts.timestamp);
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > maxSkew * 1000) {
    return { ok: false, reason: 'Request timestamp outside allowed ±150s window' };
  }

  // 2. Signature headers
  const headerVal = (k: string): string => {
    const v = opts.headers[k];
    return typeof v === 'string' ? v.trim() : Array.isArray(v) ? (v[0] ?? '').trim() : '';
  };
  const certUrlRaw = headerVal('signaturecertchainurl');
  const sig256 = headerVal('signature-256');
  const sigLegacy = headerVal('signature');
  if (!certUrlRaw) return { ok: false, reason: 'Missing SignatureCertChainUrl header' };
  if (!sig256 && !sigLegacy) return { ok: false, reason: 'Missing Signature header' };

  let certUrl: URL;
  try {
    certUrl = validateAlexaCertUrl(certUrlRaw);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  // 3. Fetch & cache PEM chain
  let certs: X509Certificate[];
  const cached = certCache.get(certUrl.href);
  if (cached && cached.expiresAt > nowMs) {
    certs = cached.certs;
  } else {
    try {
      const pem = opts.fetchCert
        ? await opts.fetchCert(certUrl.href)
        : await (async () => {
          const res = await fetch(certUrl.href, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) throw new Error(`Certificate fetch failed (HTTP ${res.status})`);
          return res.text();
        })();
      certs = parsePemCertificateChain(pem);
      if (certs.length === 0) return { ok: false, reason: 'No X.509 certificates found in chain' };
      if (certCache.size > 20) certCache.clear();
      certCache.set(certUrl.href, { certs, expiresAt: nowMs + CERT_CACHE_TTL_MS });
    } catch (err) {
      return { ok: false, reason: (err as Error).message || 'Failed to load signing certificate' };
    }
  }

  const leaf = certs[0]!;
  // 4. Validity dates & SAN check
  const notBefore = Date.parse(leaf.validFrom);
  const notAfter = Date.parse(leaf.validTo);
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter) || nowMs < notBefore || nowMs > notAfter) {
    return { ok: false, reason: 'Signing certificate expired or not yet valid' };
  }
  if (!certHasEchoApiSan(leaf)) {
    return { ok: false, reason: 'Signing certificate SAN does not contain echo-api.amazon.com' };
  }

  // 5. Verify internal certificate chain links (leaf -> intermediate(s))
  for (let i = 0; i < certs.length - 1; i++) {
    try {
      if (!certs[i]!.verify(certs[i + 1]!.publicKey)) {
        return { ok: false, reason: `Certificate chain link ${i} failed verification` };
      }
    } catch {
      return { ok: false, reason: `Certificate chain link ${i} error` };
    }
  }

  // 6. Verify RSA signature over raw request body
  try {
    if (sig256) {
      const sigBuf = Buffer.from(sig256, 'base64');
      if (verifyCryptoSig('sha256', opts.rawBody, leaf.publicKey, sigBuf)) return { ok: true };
      return { ok: false, reason: 'Signature-256 verification failed' };
    }
    const sigBuf = Buffer.from(sigLegacy, 'base64');
    if (verifyCryptoSig('sha256', opts.rawBody, leaf.publicKey, sigBuf)) return { ok: true };
    if (verifyCryptoSig('sha1', opts.rawBody, leaf.publicKey, sigBuf)) return { ok: true };
    return { ok: false, reason: 'Signature verification failed' };
  } catch {
    return { ok: false, reason: 'Cryptographic signature verification error' };
  }
}

export function clearAlexaCertCache(): void {
  certCache.clear();
}

const BR_TO_CODE: Record<AlexaBitrateKbps, string> = { 128: '1', 192: '2', 256: '3', 320: '4' };
const CODE_TO_BR: Record<string, AlexaBitrateKbps> = { '1': 128, '2': 192, '3': 256, '4': 320 };

function formatUuidFromHex32(hex32: string): string {
  return `${hex32.slice(0, 8)}-${hex32.slice(8, 12)}-${hex32.slice(12, 16)}-${hex32.slice(16, 20)}-${hex32.slice(20, 32)}`;
}

/**
 * Compact HMAC-SHA256 (192-bit tag) stream token (~76 chars, well within Fastify's 100-char maxParamLength):
 * `<k:1><uuidHex:32><fmt:1><brCode:1><expBase36:6..8>.<hmacBase64Url:32>`
 */
export function signAlexaStreamToken(payload: AlexaStreamTokenPayload, secret: string): string {
  const hex32 = payload.id.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex32)) throw new Error('Invalid UUID in Alexa stream token payload');
  const fmtCode = payload.fmt === 'aac' ? 'a' : 'm';
  const brCode = BR_TO_CODE[payload.br] ?? '3';
  const expB36 = Math.max(0, Math.floor(payload.exp)).toString(36);
  const body = `${payload.k}${hex32}${fmtCode}${brCode}${expB36}`;
  const sig = createHmac('sha256', secret).update(body).digest().subarray(0, 24).toString('base64url');
  return `${body}.${sig}`;
}

export function verifyAlexaStreamToken(
  rawToken: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): AlexaStreamTokenPayload | null {
  // Strip optional `.mp3` / `.m4a` extension appended for Echo firmware compatibility.
  const stripped = rawToken.replace(/\.(?:mp3|m4a|aac)$/i, '');
  const dot = stripped.lastIndexOf('.');
  if (dot <= 35) return null;
  const body = stripped.slice(0, dot);
  const sig = stripped.slice(dot + 1);
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret).update(body).digest().subarray(0, 24).toString('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const m = /^([tr])([0-9a-f]{32})([ma])([1234])([0-9a-z]{1,12})$/.exec(body);
  if (!m) return null;
  const exp = Number.parseInt(m[5]!, 36);
  if (!Number.isFinite(exp) || exp < nowSec) return null;
  return {
    k: m[1] as 't' | 'r',
    id: formatUuidFromHex32(m[2]!),
    fmt: m[3] === 'a' ? 'aac' : 'mp3',
    br: CODE_TO_BR[m[4]!] ?? 256,
    exp,
  };
}

function safeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// ---------- 2. Speech Normalization, Fuzzy Scoring, Spoken Decade Parsing & Voice Simulator ----------

export function normalizeSpeechQuery(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingThe(s: string): string {
  return s.replace(/^the\s+/, '');
}

/** Fuzzy match score (0 = no match, up to 100 = exact match) resilient to Alexa ASR punctuation/article differences. */
export function scoreTextMatch(candidate: string, query: string): number {
  const c = normalizeSpeechQuery(candidate);
  const q = normalizeSpeechQuery(query);
  if (!c || !q) return 0;
  if (c === q) return 100;
  const cNoThe = stripLeadingThe(c);
  const qNoThe = stripLeadingThe(q);
  if (cNoThe === qNoThe) return 96;
  if (c.startsWith(q) || cNoThe.startsWith(qNoThe)) return 86;
  if (` ${c} `.includes(` ${q} `) || ` ${cNoThe} `.includes(` ${qNoThe} `)) return 76;
  if (c.includes(q) || cNoThe.includes(qNoThe)) return 66;
  if (q.includes(cNoThe) && cNoThe.length >= 3) return 58;

  const qTokens = qNoThe.split(' ').filter((t) => t.length >= 2);
  if (qTokens.length === 0) return 0;
  const cTokens = new Set(cNoThe.split(' '));
  let matched = 0;
  for (const qt of qTokens) {
    if (cTokens.has(qt) || [...cTokens].some((ct) => ct.startsWith(qt) || (qt.length >= 4 && ct.includes(qt)))) {
      matched += 1;
    }
  }
  const ratio = matched / qTokens.length;
  if (ratio >= 0.99) return 72;
  if (ratio >= 0.65) return Math.round(45 * ratio + 15);
  return 0;
}

const DECADE_WORDS: Record<string, { startYear: number; label: string }> = {
  fifties: { startYear: 1950, label: '1950s' },
  '50s': { startYear: 1950, label: '1950s' },
  '1950s': { startYear: 1950, label: '1950s' },
  sixties: { startYear: 1960, label: '1960s' },
  '60s': { startYear: 1960, label: '1960s' },
  '1960s': { startYear: 1960, label: '1960s' },
  seventies: { startYear: 1970, label: '1970s' },
  '70s': { startYear: 1970, label: '1970s' },
  '1970s': { startYear: 1970, label: '1970s' },
  eighties: { startYear: 1980, label: '1980s' },
  '80s': { startYear: 1980, label: '1980s' },
  '1980s': { startYear: 1980, label: '1980s' },
  nineties: { startYear: 1990, label: '1990s' },
  '90s': { startYear: 1990, label: '1990s' },
  '1990s': { startYear: 1990, label: '1990s' },
  '2000s': { startYear: 2000, label: '2000s' },
  '00s': { startYear: 2000, label: '2000s' },
  'two thousands': { startYear: 2000, label: '2000s' },
  aughts: { startYear: 2000, label: '2000s' },
  noughties: { startYear: 2000, label: '2000s' },
  '2010s': { startYear: 2010, label: '2010s' },
  '10s': { startYear: 2010, label: '2010s' },
  tens: { startYear: 2010, label: '2010s' },
  'twenty tens': { startYear: 2010, label: '2010s' },
  '2020s': { startYear: 2020, label: '2020s' },
  '20s': { startYear: 2020, label: '2020s' },
  twenties: { startYear: 2020, label: '2020s' },
  'twenty twenties': { startYear: 2020, label: '2020s' },
};

export function parseSpokenDecade(raw: string): { startYear: number; endYear: number; label: string } | null {
  const norm = normalizeSpeechQuery(raw).replace(/^the\s+/, '').replace(/\s+(music|hits|songs|tracks|era)$/, '').trim();
  if (!norm) return null;
  const mapped = DECADE_WORDS[norm];
  if (mapped) return { startYear: mapped.startYear, endYear: mapped.startYear + 9, label: mapped.label };
  const yMatch = /^(19\d0|20\d0)s?$/.exec(norm);
  if (yMatch) {
    const startYear = Number(yMatch[1]);
    return { startYear, endYear: startYear + 9, label: `${startYear}s` };
  }
  const exactYear = /^(19\d{2}|20\d{2})$/.exec(norm);
  if (exactYear) {
    const yr = Number(exactYear[1]);
    return { startYear: yr, endYear: yr, label: String(yr) };
  }
  return null;
}

const GENRE_ALIASES: Record<string, string[]> = {
  'hip hop': ['hip-hop', 'hip hop', 'rap'],
  rap: ['rap', 'hip-hop', 'hip hop'],
  'r and b': ['r&b', 'rnb', 'rhythm and blues'],
  rnb: ['r&b', 'rnb'],
  'lo fi': ['lo-fi', 'lofi', 'lo fi'],
  lofi: ['lo-fi', 'lofi'],
  electronic: ['electronic', 'edm', 'electronica', 'house', 'techno', 'synthwave'],
  edm: ['edm', 'electronic', 'dance', 'house'],
  'drum and bass': ['dnb', 'drum and bass', 'drum & bass'],
  dnb: ['dnb', 'drum and bass'],
  'k pop': ['k-pop', 'kpop'],
  'j pop': ['j-pop', 'jpop'],
  alt: ['alternative', 'alternative rock', 'indie'],
  'alt rock': ['alternative rock', 'alternative'],
  'classic rock': ['classic rock', 'rock'],
  chill: ['chill', 'chillout', 'ambient', 'lo-fi', 'downtempo'],
  workout: ['electronic', 'hip-hop', 'rock', 'pop', 'dance'],
  focus: ['ambient', 'instrumental', 'classical', 'lo-fi', 'soundtrack'],
};

function expandGenreTerms(raw: string): string[] {
  const norm = normalizeSpeechQuery(raw);
  const terms = new Set<string>([raw.trim().toLowerCase(), norm]);
  const alias = GENRE_ALIASES[norm];
  if (alias) {
    for (const a of alias) terms.add(a);
  }
  return [...terms].filter(Boolean);
}

/** Parses a plain-English phrase in the Muse UI Voice Simulator into an Alexa IntentRequest. */
export function parseVoiceSimulatorUtterance(rawText: string): { intentName: string; slots: Record<string, AlexaSlot> } {
  const text = rawText.trim().replace(/[.?!]+$/, '').trim();
  const lower = text.toLowerCase();
  const slot = (name: string, value: string): AlexaSlot => ({ name, value: value.trim() });

  if (!text || /^(open|launch|start)\b/.test(lower)) {
    return { intentName: '__LAUNCH__', slots: {} };
  }
  if (/^(help|what can i say|commands)/.test(lower)) return { intentName: 'AMAZON.HelpIntent', slots: {} };
  if (/^(pause|hold on)$/.test(lower)) return { intentName: 'AMAZON.PauseIntent', slots: {} };
  if (/^(stop|quiet|shut up|turn off)$/.test(lower)) return { intentName: 'AMAZON.StopIntent', slots: {} };
  if (/^(resume|continue|unpause|keep playing)$/.test(lower)) return { intentName: 'AMAZON.ResumeIntent', slots: {} };
  if (/^(next|skip|next song|next track|skip track)$/.test(lower)) return { intentName: 'AMAZON.NextIntent', slots: {} };
  if (/^(previous|back|last song|previous track)$/.test(lower)) return { intentName: 'AMAZON.PreviousIntent', slots: {} };
  if (/^(start over|restart|replay)$/.test(lower)) return { intentName: 'AMAZON.StartOverIntent', slots: {} };
  if (/^(shuffle on|turn on shuffle|enable shuffle)$/.test(lower)) return { intentName: 'AMAZON.ShuffleOnIntent', slots: {} };
  if (/^(shuffle off|turn off shuffle|disable shuffle)$/.test(lower)) return { intentName: 'AMAZON.ShuffleOffIntent', slots: {} };
  if (/^(loop on|repeat on|turn on loop|turn on repeat)$/.test(lower)) return { intentName: 'AMAZON.LoopOnIntent', slots: {} };
  if (/^(loop off|repeat off|turn off loop|turn off repeat)$/.test(lower)) return { intentName: 'AMAZON.LoopOffIntent', slots: {} };
  if (/^(repeat|repeat this song|repeat track)$/.test(lower)) return { intentName: 'AMAZON.RepeatIntent', slots: {} };
  if (/^(what'?s playing|what song is this|who sings this|who is this|now playing|what album is this)$/.test(lower)) {
    return { intentName: 'WhatsPlayingIntent', slots: {} };
  }
  if (/^(like|heart|love|favorite|save)\s+(this\s+)?(song|track)$/.test(lower)) {
    return { intentName: 'LikeTrackIntent', slots: {} };
  }
  if (/^(unlike|unheart|unfavorite|remove)\s+(this\s+)?(song|track)/.test(lower)) {
    return { intentName: 'UnlikeTrackIntent', slots: {} };
  }
  if (/^(how many songs|how big is my library|library stats|what'?s in my library)/.test(lower)) {
    return { intentName: 'LibraryStatsIntent', slots: {} };
  }

  let m = /^(?:add|save)\s+(?:this\s+(?:song|track)\s+)?to\s+(?:my\s+)?(?:playlist\s+)?(.+?)(?:\s+playlist)?$/i.exec(text);
  if (m?.[1] && !/^(?:the\s+)?queue$/i.test(m[1])) {
    return { intentName: 'AddToPlaylistIntent', slots: { Playlist: slot('Playlist', m[1]) } };
  }

  m = /^(?:add|queue)\s+(.+?)\s+by\s+(.+?)(?:\s+to\s+(?:the\s+)?queue|\s+next)?$/i.exec(text);
  if (m?.[1] && m[2]) {
    return { intentName: 'QueueAddIntent', slots: { Song: slot('Song', m[1]), Artist: slot('Artist', m[2]) } };
  }
  m = /^(?:(?:add|queue)\s+(.+?)\s+(?:to\s+(?:the\s+)?queue|next)|queue\s+(.+)|play\s+(.+?)\s+next)$/i.exec(text);
  const qSong = m?.[1] || m?.[2] || m?.[3];
  if (qSong) {
    return { intentName: 'QueueAddIntent', slots: { Song: slot('Song', qSong) } };
  }

  if (/\b(something like this|more like this|similar music|similar songs|track radio)\b/i.test(lower)) {
    return { intentName: 'PlaySimilarIntent', slots: {} };
  }
  if (/\b(favorites|favourites|liked songs|liked tracks|hearted songs|my likes)\b/i.test(lower)) {
    return {
      intentName: 'PlayFavoritesIntent',
      slots: /\bshuffle\b/i.test(lower) ? { ShuffleMode: slot('ShuffleMode', 'shuffle') } : {},
    };
  }
  if (/\b(recently added|newest music|new additions|latest albums|what i added)\b/i.test(lower)) {
    return { intentName: 'PlayRecentlyAddedIntent', slots: {} };
  }
  if (/\b(most played|top songs|top tracks|heavy rotation)\b/i.test(lower)) {
    return { intentName: 'PlayMostPlayedIntent', slots: {} };
  }
  if (/^(?:play\s+(?:something|random music|music)|shuffle\s+(?:my\s+)?(?:music|library)|surprise me)$/i.test(lower)) {
    return { intentName: 'PlayRandomIntent', slots: {} };
  }

  m = /^(?:play|shuffle)\s+(?:my\s+)?playlist\s+(.+)$/i.exec(text)
    ?? /^(?:play|shuffle)\s+(?:my\s+)?(.+?)\s+playlist$/i.exec(text);
  if (m?.[1]) {
    return {
      intentName: 'PlayPlaylistIntent',
      slots: {
        Playlist: slot('Playlist', m[1]),
        ...(/^shuffle\b/i.test(lower) ? { ShuffleMode: slot('ShuffleMode', 'shuffle') } : {}),
      },
    };
  }

  m = /^(?:play|put on)\s+(?:the\s+)?album\s+(.+?)\s+by\s+(.+)$/i.exec(text);
  if (m?.[1] && m[2]) {
    return { intentName: 'PlayAlbumIntent', slots: { Album: slot('Album', m[1]), Artist: slot('Artist', m[2]) } };
  }
  m = /^(?:play|put on)\s+(?:the\s+)?album\s+(.+)$/i.exec(text);
  if (m?.[1]) {
    return { intentName: 'PlayAlbumIntent', slots: { Album: slot('Album', m[1]) } };
  }

  m = /^(?:play|tune to)\s+(?:radio\s+station\s+|internet\s+radio\s+|live\s+radio\s+)?(.+?)\s+radio$/i.exec(text)
    ?? /^(?:play|tune to)\s+(?:radio\s+station|station)\s+(.+)$/i.exec(text);
  if (m?.[1]) {
    return { intentName: 'PlayRadioIntent', slots: { Station: slot('Station', m[1]) } };
  }
  if (/^(?:play\s+)?(?:internet|live)?\s*radio$/i.test(lower)) {
    return { intentName: 'PlayRadioIntent', slots: {} };
  }

  m = /^(?:play|put on)\s+(?:music\s+from\s+(?:the\s+)?)?(?:the\s+)?(fifties|sixties|seventies|eighties|nineties|two thousands|aughts|noughties|twenty tens|twenty twenties|\d{2,4}s?)(?:\s+(?:music|hits|songs))?$/i.exec(text);
  if (m?.[1] && parseSpokenDecade(m[1])) {
    return { intentName: 'PlayDecadeIntent', slots: { Decade: slot('Decade', m[1]) } };
  }

  m = /^(?:play|put on)\s+(?:some\s+)?(.+?)\s+music$/i.exec(text);
  if (m?.[1]) {
    if (parseSpokenDecade(m[1])) {
      return { intentName: 'PlayDecadeIntent', slots: { Decade: slot('Decade', m[1]) } };
    }
    return { intentName: 'PlayGenreIntent', slots: { Genre: slot('Genre', m[1]) } };
  }

  m = /^(?:play|put on)\s+(?:the\s+song\s+|the\s+track\s+)?(.+?)\s+by\s+(.+)$/i.exec(text);
  if (m?.[1] && m[2]) {
    return { intentName: 'PlaySongIntent', slots: { Song: slot('Song', m[1]), Artist: slot('Artist', m[2]) } };
  }

  m = /^(?:play|shuffle)\s+(?:music|songs|tracks)\s+by\s+(.+)$/i.exec(text)
    ?? /^shuffle\s+(.+)$/i.exec(text);
  if (m?.[1]) {
    return {
      intentName: 'PlayArtistIntent',
      slots: {
        Artist: slot('Artist', m[1]),
        ...(/^shuffle\b/i.test(lower) ? { ShuffleMode: slot('ShuffleMode', 'shuffle') } : {}),
      },
    };
  }

  m = /^(?:play|put on)\s+(?:the\s+song\s+|the\s+track\s+)(.+)$/i.exec(text);
  if (m?.[1]) {
    return { intentName: 'PlaySongIntent', slots: { Song: slot('Song', m[1]) } };
  }

  m = /^(?:play|put on)\s+(.+)$/i.exec(text);
  if (m?.[1]) {
    // Generic "play X" -> PlayAnyIntent tries exact artist/album/playlist/song/genre intelligently!
    return { intentName: 'PlayAnyIntent', slots: { Query: slot('Query', m[1]) } };
  }

  return { intentName: 'AMAZON.FallbackIntent', slots: {} };
}

// ---------- 3. Dynamic Library-Seeded Alexa Interaction Model Generator ----------

function dedupeSlotValues(items: string[], limit = 100): Array<{ name: { value: string } }> {
  const seen = new Set<string>();
  const out: Array<{ name: { value: string } }> = [];
  for (const raw of items) {
    const clean = raw.replace(/[^\p{L}\p{N}\s'&-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!clean || clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: { value: clean } });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Generates a ready-to-paste Alexa Developer Console Interaction Model JSON, dynamically enriched
 * with artists, albums, playlists, genres, and radio stations from the user's Muse library.
 */
export function buildAlexaInteractionModel(opts: {
  invocationName?: string;
  artists?: string[];
  albums?: string[];
  songs?: string[];
  playlists?: string[];
  genres?: string[];
  stations?: string[];
}) {
  const invocationName = (opts.invocationName ?? 'muse music')
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'muse music';

  const playlistValues = dedupeSlotValues([
    ...(opts.playlists ?? []),
    'Chill Vibes',
    'Workout',
    'Favorites',
    'Road Trip',
    'Focus',
  ]);
  const genreValues = dedupeSlotValues([
    ...(opts.genres ?? []),
    'Rock',
    'Pop',
    'Jazz',
    'Hip Hop',
    'Electronic',
    'Indie',
    'Classical',
    'Lo-Fi',
    'Metal',
    'Country',
    'R&B',
    'Soul',
    'Funk',
    'Ambient',
    'Synthwave',
  ]);
  const stationValues = dedupeSlotValues([
    ...(opts.stations ?? []),
    'Jazz',
    'Indie',
    'Chill',
    'News',
    'Classical',
  ]);
  const queryValues = dedupeSlotValues([
    ...(opts.artists ?? []).slice(0, 40),
    ...(opts.albums ?? []).slice(0, 30),
    ...(opts.songs ?? []).slice(0, 30),
    ...(opts.playlists ?? []).slice(0, 20),
    'Rock',
    'Jazz',
  ], 120);

  return {
    interactionModel: {
      languageModel: {
        invocationName,
        intents: [
          {
            name: 'PlaySongIntent',
            slots: [
              { name: 'Song', type: 'AMAZON.MusicRecording' },
              { name: 'Artist', type: 'AMAZON.Musician' },
            ],
            samples: [
              'play the song {Song}',
              'play track {Song}',
              'play song {Song}',
              'play {Song} by {Artist}',
              'play the song {Song} by {Artist}',
              'put on {Song} by {Artist}',
              'listen to {Song} by {Artist}',
            ],
          },
          {
            name: 'PlayArtistIntent',
            slots: [
              { name: 'Artist', type: 'AMAZON.Musician' },
              { name: 'ShuffleMode', type: 'MUSE_SHUFFLE_MODE' },
            ],
            samples: [
              'play music by {Artist}',
              'play songs by {Artist}',
              'play tracks by {Artist}',
              'play artist {Artist}',
              'listen to {Artist}',
              '{ShuffleMode} {Artist}',
              '{ShuffleMode} songs by {Artist}',
              '{ShuffleMode} music by {Artist}',
            ],
          },
          {
            name: 'PlayAlbumIntent',
            slots: [
              { name: 'Album', type: 'AMAZON.MusicAlbum' },
              { name: 'Artist', type: 'AMAZON.Musician' },
            ],
            samples: [
              'play the album {Album}',
              'play album {Album}',
              'put on the album {Album}',
              'play the album {Album} by {Artist}',
              'play album {Album} by {Artist}',
              'listen to the album {Album}',
            ],
          },
          {
            name: 'PlayPlaylistIntent',
            slots: [
              { name: 'Playlist', type: 'MUSE_PLAYLIST' },
              { name: 'ShuffleMode', type: 'MUSE_SHUFFLE_MODE' },
            ],
            samples: [
              'play my playlist {Playlist}',
              'play playlist {Playlist}',
              'play the playlist {Playlist}',
              'play my {Playlist} playlist',
              'play the {Playlist} playlist',
              'put on {Playlist} playlist',
              '{ShuffleMode} my playlist {Playlist}',
              '{ShuffleMode} playlist {Playlist}',
              '{ShuffleMode} my {Playlist} playlist',
            ],
          },
          {
            name: 'PlayGenreIntent',
            slots: [{ name: 'Genre', type: 'MUSE_GENRE' }],
            samples: [
              'play {Genre} music',
              'play some {Genre}',
              'play some {Genre} music',
              'put on {Genre} music',
              'put on some {Genre}',
              'play genre {Genre}',
            ],
          },
          {
            name: 'PlayDecadeIntent',
            slots: [{ name: 'Decade', type: 'MUSE_DECADE' }],
            samples: [
              'play {Decade} music',
              'play {Decade} hits',
              'play music from the {Decade}',
              'play songs from the {Decade}',
              'put on {Decade} music',
            ],
          },
          {
            name: 'PlayFavoritesIntent',
            slots: [{ name: 'ShuffleMode', type: 'MUSE_SHUFFLE_MODE' }],
            samples: [
              'play my favorites',
              'play my liked songs',
              'play my hearted songs',
              'play liked songs',
              'play favorites',
              '{ShuffleMode} my favorites',
              '{ShuffleMode} my liked songs',
            ],
          },
          {
            name: 'PlayRecentlyAddedIntent',
            slots: [],
            samples: [
              'play recently added',
              'play recently added music',
              'play my newest music',
              'play my latest albums',
              'play what I added recently',
            ],
          },
          {
            name: 'PlayMostPlayedIntent',
            slots: [],
            samples: [
              'play my most played',
              'play my top songs',
              'play my top tracks',
              'play heavy rotation',
              'play what I listen to most',
            ],
          },
          {
            name: 'PlayRadioIntent',
            slots: [{ name: 'Station', type: 'MUSE_RADIO_STATION' }],
            samples: [
              'play {Station} radio',
              'play radio station {Station}',
              'play station {Station}',
              'tune to {Station} radio',
              'play internet radio',
              'play live radio',
              'play radio',
            ],
          },
          {
            name: 'PlayRandomIntent',
            slots: [],
            samples: [
              'play something',
              'play random music',
              'shuffle my library',
              'shuffle my music',
              'surprise me',
              'play music',
            ],
          },
          {
            name: 'PlaySimilarIntent',
            slots: [{ name: 'Seed', type: 'MUSE_SEARCH_QUERY' }],
            samples: [
              'play something like this',
              'play more like this',
              'play similar music',
              'play similar songs',
              'start track radio',
              'play music like {Seed}',
            ],
          },
          {
            name: 'PlayAnyIntent',
            slots: [{ name: 'Query', type: 'MUSE_SEARCH_QUERY' }],
            samples: [
              'play {Query}',
              'put on {Query}',
              'listen to {Query}',
            ],
          },
          {
            name: 'QueueAddIntent',
            slots: [
              { name: 'Song', type: 'AMAZON.MusicRecording' },
              { name: 'Artist', type: 'AMAZON.Musician' },
            ],
            samples: [
              'add {Song} to the queue',
              'queue {Song}',
              'play {Song} next',
              'queue {Song} by {Artist}',
              'add {Song} by {Artist} to the queue',
              'play {Song} by {Artist} next',
            ],
          },
          {
            name: 'WhatsPlayingIntent',
            slots: [],
            samples: [
              'what is playing',
              "what's playing",
              'what song is this',
              'what track is this',
              'who sings this',
              'who is this',
              'what album is this',
              'now playing',
            ],
          },
          {
            name: 'LikeTrackIntent',
            slots: [],
            samples: [
              'like this song',
              'like this track',
              'favorite this song',
              'heart this song',
              'love this song',
              'save this song',
            ],
          },
          {
            name: 'UnlikeTrackIntent',
            slots: [],
            samples: [
              'unlike this song',
              'unlike this track',
              'remove this from my favorites',
              'remove this from liked songs',
            ],
          },
          {
            name: 'AddToPlaylistIntent',
            slots: [{ name: 'Playlist', type: 'MUSE_PLAYLIST' }],
            samples: [
              'add this song to {Playlist}',
              'add this to my {Playlist} playlist',
              'add this to playlist {Playlist}',
              'save this song to {Playlist}',
              'save this to my {Playlist} playlist',
            ],
          },
          {
            name: 'LibraryStatsIntent',
            slots: [],
            samples: [
              'how many songs do I have',
              'how big is my library',
              'tell me about my library',
              'library stats',
            ],
          },
          { name: 'AMAZON.PauseIntent', samples: [] },
          { name: 'AMAZON.ResumeIntent', samples: [] },
          { name: 'AMAZON.StopIntent', samples: [] },
          { name: 'AMAZON.CancelIntent', samples: [] },
          { name: 'AMAZON.NextIntent', samples: [] },
          { name: 'AMAZON.PreviousIntent', samples: [] },
          { name: 'AMAZON.StartOverIntent', samples: [] },
          { name: 'AMAZON.ShuffleOnIntent', samples: [] },
          { name: 'AMAZON.ShuffleOffIntent', samples: [] },
          { name: 'AMAZON.LoopOnIntent', samples: [] },
          { name: 'AMAZON.LoopOffIntent', samples: [] },
          { name: 'AMAZON.RepeatIntent', samples: [] },
          { name: 'AMAZON.HelpIntent', samples: [] },
          { name: 'AMAZON.FallbackIntent', samples: [] },
        ],
        types: [
          { name: 'MUSE_PLAYLIST', values: playlistValues },
          { name: 'MUSE_GENRE', values: genreValues },
          { name: 'MUSE_RADIO_STATION', values: stationValues },
          { name: 'MUSE_SEARCH_QUERY', values: queryValues },
          {
            name: 'MUSE_SHUFFLE_MODE',
            values: [
              { name: { value: 'shuffle' } },
              { name: { value: 'mix' } },
            ],
          },
          {
            name: 'MUSE_DECADE',
            values: [
              { name: { value: 'fifties' } },
              { name: { value: 'sixties' } },
              { name: { value: 'seventies' } },
              { name: { value: 'eighties' } },
              { name: { value: 'nineties' } },
              { name: { value: '2000s' } },
              { name: { value: '2010s' } },
              { name: { value: '2020s' } },
            ],
          },
        ],
      },
    },
  };
}

// ---------- 4. Response & Directive Builders ----------

function safeAlexaHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('https://')) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function buildStreamUrl(
  baseUrl: string,
  item: AlexaQueueItem,
  cfg: StoredAlexaConfig,
): string {
  const ext = item.kind === 'radio' ? 'mp3' : (cfg.audioFormat === 'aac' ? 'm4a' : 'mp3');
  const signed = signAlexaStreamToken(
    {
      k: item.kind === 'radio' ? 'r' : 't',
      id: item.kind === 'radio' ? item.stationId : item.fileId,
      fmt: cfg.audioFormat,
      br: cfg.bitrateKbps,
      exp: Math.floor(Date.now() / 1000) + STREAM_TOKEN_TTL_SEC,
    },
    cfg.streamSecret,
  );
  return `${baseUrl.replace(/\/+$/, '')}/api/music/alexa/stream/${signed}.${ext}`;
}

function buildAudioMetadata(item: AlexaQueueItem): Record<string, unknown> {
  const subtitle = item.album ? `${item.artist} · ${item.album}` : item.artist;
  const httpsArt = safeAlexaHttpsUrl(item.coverUrl);
  const meta: Record<string, unknown> = {
    title: item.title.slice(0, 128),
    subtitle: subtitle.slice(0, 128),
  };
  if (httpsArt) {
    meta.art = { contentDescription: item.title.slice(0, 128), sources: [{ url: httpsArt }] };
    meta.backgroundImage = { contentDescription: item.title.slice(0, 128), sources: [{ url: httpsArt }] };
  }
  return meta;
}

export function buildAudioPlayerPlayDirective(opts: {
  playBehavior: 'REPLACE_ALL' | 'ENQUEUE' | 'REPLACE_ENQUEUED';
  url: string;
  token: string;
  expectedPreviousToken?: string;
  offsetInMilliseconds?: number;
  item: AlexaQueueItem;
}): Record<string, unknown> {
  const stream: Record<string, unknown> = {
    url: opts.url,
    token: opts.token,
    offsetInMilliseconds: Math.max(0, Math.round(opts.offsetInMilliseconds ?? 0)),
  };
  if (opts.playBehavior === 'ENQUEUE' && opts.expectedPreviousToken) {
    stream.expectedPreviousToken = opts.expectedPreviousToken;
  }
  return {
    type: 'AudioPlayer.Play',
    playBehavior: opts.playBehavior,
    audioItem: {
      stream,
      metadata: buildAudioMetadata(opts.item),
    },
  };
}

function speakResponse(
  text: string,
  opts: {
    shouldEndSession?: boolean;
    reprompt?: string;
    cardTitle?: string;
    cardContent?: string;
    cardImage?: string | null;
    directives?: Array<Record<string, unknown>>;
  } = {},
): AlexaResponse {
  const resp: AlexaResponse['response'] = {
    outputSpeech: { type: 'PlainText', text },
    shouldEndSession: opts.shouldEndSession ?? true,
  };
  if (opts.reprompt && !resp.shouldEndSession) {
    resp.reprompt = { outputSpeech: { type: 'PlainText', text: opts.reprompt } };
  }
  if (opts.cardTitle) {
    const img = safeAlexaHttpsUrl(opts.cardImage);
    resp.card = img
      ? {
        type: 'Standard',
        title: opts.cardTitle.slice(0, 120),
        text: (opts.cardContent ?? text).slice(0, 500),
        image: { smallImageUrl: img, largeImageUrl: img },
      }
      : {
        type: 'Simple',
        title: opts.cardTitle.slice(0, 120),
        content: (opts.cardContent ?? text).slice(0, 500),
      };
  }
  if (opts.directives?.length) resp.directives = opts.directives;
  return { version: '1.0', response: resp };
}

function directiveOnlyResponse(directives: Array<Record<string, unknown>> = []): AlexaResponse {
  return {
    version: '1.0',
    response: directives.length ? { directives } : {},
  };
}

function makeStreamInstanceToken(index: number): string {
  return `m:${index}:${randomBytes(6).toString('hex')}`;
}

function shuffleKeepingFirst<T>(items: T[], keepIndex = -1): T[] {
  if (items.length <= 1) return [...items];
  const out = [...items];
  let pinned: T | undefined;
  if (keepIndex >= 0 && keepIndex < out.length) {
    pinned = out.splice(keepIndex, 1)[0];
  }
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return pinned !== undefined ? [pinned, ...out] : out;
}

function getSlotValue(intent: AlexaRequestEnvelope['request']['intent'], name: string): string {
  const s = intent?.slots?.[name];
  if (!s) return '';
  const resolved = s.resolutions?.resolutionsPerAuthority?.find(
    (a) => a.status?.code === 'ER_SUCCESS_MATCH' && a.values?.[0]?.value?.name,
  )?.values?.[0]?.value?.name;
  return (resolved || s.value || '').trim();
}

// ---------- 5. Config & Session Persistence ----------

function defaultConfig(): StoredAlexaConfig {
  return {
    enabled: false,
    invocationName: 'muse music',
    skillId: '',
    verifySignatures: true,
    linkedUserId: null,
    audioFormat: 'mp3',
    bitrateKbps: 256,
    scrobblePlays: true,
    webhookToken: randomBytes(24).toString('hex'),
    streamSecret: randomBytes(32).toString('hex'),
    updatedAt: new Date().toISOString(),
  };
}

async function loadOrInitConfig(db: pg.Pool): Promise<StoredAlexaConfig> {
  const saved = await getSetting<Partial<StoredAlexaConfig>>(db, SETTINGS_KEY);
  if (saved?.webhookToken && saved.streamSecret) {
    return {
      enabled: Boolean(saved.enabled),
      invocationName: saved.invocationName?.trim() || 'muse music',
      skillId: saved.skillId?.trim() || '',
      verifySignatures: saved.verifySignatures ?? true,
      linkedUserId: saved.linkedUserId ?? null,
      audioFormat: saved.audioFormat === 'aac' ? 'aac' : 'mp3',
      bitrateKbps: saved.bitrateKbps === 128 || saved.bitrateKbps === 192 || saved.bitrateKbps === 256 || saved.bitrateKbps === 320 ? saved.bitrateKbps : 256,
      scrobblePlays: saved.scrobblePlays ?? true,
      webhookToken: saved.webhookToken,
      streamSecret: saved.streamSecret,
      updatedAt: saved.updatedAt ?? new Date().toISOString(),
    };
  }
  const fresh = defaultConfig();
  await setSetting(db, SETTINGS_KEY, sealFields(fresh));
  return fresh;
}

async function resolveLinkedUser(db: pg.Pool, cfg: StoredAlexaConfig): Promise<{ userId: string | null; ownerKey: string; username: string; isAdmin: boolean }> {
  if (cfg.linkedUserId && UUID_RE.test(cfg.linkedUserId)) {
    const { rows: [u] } = await db.query<{ id: string; username: string; roles: string[] }>(
      `select id, username, roles from app_user where id = $1`,
      [cfg.linkedUserId],
    );
    if (u) return { userId: u.id, ownerKey: u.id, username: u.username, isAdmin: (u.roles ?? []).includes('admin') };
  }
  const { rows: [admin] } = await db.query<{ id: string; username: string; roles: string[] }>(
    `select id, username, roles from app_user order by ('admin' = any(roles)) desc, created_at asc limit 1`,
  );
  if (admin) return { userId: admin.id, ownerKey: admin.id, username: admin.username, isAdmin: (admin.roles ?? []).includes('admin') };
  return { userId: null, ownerKey: 'local', username: 'Muse', isAdmin: true };
}

async function loadSession(db: pg.Pool, deviceId: string): Promise<AlexaSessionState | null> {
  const { rows: [r] } = await db.query<{
    device_id: string;
    queue: AlexaQueueItem[];
    original_queue: AlexaQueueItem[];
    queue_index: number;
    offset_ms: string | number;
    shuffle: boolean;
    loop_mode: AlexaLoopMode;
    context_label: string | null;
    current_token: string | null;
    enqueued_token: string | null;
    is_playing: boolean;
    consecutive_failures: number;
    updated_at: string;
  }>(
    `select device_id, queue, original_queue, queue_index, offset_ms, shuffle, loop_mode,
            context_label, current_token, enqueued_token, is_playing, consecutive_failures, updated_at
       from music_alexa_session where device_id = $1`,
    [deviceId],
  );
  if (!r) return null;
  return {
    deviceId: r.device_id,
    queue: Array.isArray(r.queue) ? r.queue : [],
    originalQueue: Array.isArray(r.original_queue) ? r.original_queue : [],
    queueIndex: r.queue_index ?? 0,
    offsetMs: Number(r.offset_ms ?? 0),
    shuffle: Boolean(r.shuffle),
    loopMode: r.loop_mode ?? 'off',
    contextLabel: r.context_label,
    currentToken: r.current_token,
    enqueuedToken: r.enqueued_token,
    isPlaying: Boolean(r.is_playing),
    consecutiveFailures: r.consecutive_failures ?? 0,
    updatedAt: r.updated_at,
  };
}

async function saveSession(db: pg.Pool, s: AlexaSessionState): Promise<void> {
  await db.query(
    `insert into music_alexa_session (
       device_id, queue, original_queue, queue_index, offset_ms, shuffle, loop_mode,
       context_label, current_token, enqueued_token, is_playing, consecutive_failures, updated_at
     ) values ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
     on conflict (device_id) do update set
       queue = excluded.queue,
       original_queue = excluded.original_queue,
       queue_index = excluded.queue_index,
       offset_ms = excluded.offset_ms,
       shuffle = excluded.shuffle,
       loop_mode = excluded.loop_mode,
       context_label = excluded.context_label,
       current_token = excluded.current_token,
       enqueued_token = excluded.enqueued_token,
       is_playing = excluded.is_playing,
       consecutive_failures = excluded.consecutive_failures,
       updated_at = now()`,
    [
      s.deviceId,
      JSON.stringify(s.queue.slice(0, MAX_QUEUE_SIZE)),
      JSON.stringify(s.originalQueue.slice(0, MAX_QUEUE_SIZE)),
      s.queueIndex,
      Math.max(0, Math.round(s.offsetMs)),
      s.shuffle,
      s.loopMode,
      s.contextLabel,
      s.currentToken,
      s.enqueuedToken,
      s.isPlaying,
      s.consecutiveFailures,
    ],
  );
}

async function recordAlexaActivity(
  db: pg.Pool,
  entry: {
    deviceId: string;
    requestType: string;
    intentName?: string | null;
    slots?: Record<string, string>;
    speech?: string | null;
    trackSummary?: string | null;
    ok?: boolean;
    error?: string | null;
  },
): Promise<void> {
  try {
    await db.query(
      `insert into music_alexa_activity (device_id, request_type, intent_name, slots, speech, track_summary, ok, error)
       values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
      [
        entry.deviceId.slice(0, 128),
        entry.requestType.slice(0, 80),
        entry.intentName ? entry.intentName.slice(0, 80) : null,
        JSON.stringify(entry.slots ?? {}),
        entry.speech ? entry.speech.slice(0, 500) : null,
        entry.trackSummary ? entry.trackSummary.slice(0, 240) : null,
        entry.ok ?? true,
        entry.error ? entry.error.slice(0, 400) : null,
      ],
    );
    await db.query(
      `delete from music_alexa_activity
        where id in (
          select id from music_alexa_activity order by created_at desc offset $1
        )`,
      [MAX_ACTIVITY_ROWS],
    );
  } catch { /* non-fatal activity logging */ }
}

// ---------- 6. Library Search & Queue Builders ----------

type RawLibraryTrackRow = {
  file_id: string;
  work_id: string;
  unit_id: string | null;
  title: string;
  artist_name: string;
  album_title: string | null;
  year: number | null;
  cover_url: string | null;
  duration_ms: number | null;
  mbid: string | null;
  album_mbid: string | null;
  genres: string[] | null;
  disc_num: number;
  track_num: number;
};

const DISC_NUM_SQL = `coalesce(case when (u.numbering->>'disc') ~ '^\\d+$' then (u.numbering->>'disc')::int end, 1)`;
const TRACK_NUM_SQL = `coalesce(case when (u.numbering->>'track') ~ '^\\d+$' then (u.numbering->>'track')::int end, 999)`;

function mapTrackRow(r: RawLibraryTrackRow): Extract<AlexaQueueItem, { kind: 'track' }> {
  const cover = r.cover_url || (r.album_mbid && UUID_RE.test(r.album_mbid) ? COVER(r.album_mbid) : null);
  return {
    kind: 'track',
    fileId: r.file_id,
    workId: r.work_id,
    unitId: r.unit_id,
    title: r.title,
    artist: r.artist_name || 'Unknown Artist',
    album: r.album_title,
    year: r.year,
    coverUrl: cover,
    durationMs: r.duration_ms,
    mbid: r.mbid,
    albumMbid: r.album_mbid,
  };
}

function baseTrackSelectSql(): string {
  const streamable = streamableAudioSql('f');
  return `
    select
      f.id as file_id,
      w.id as work_id,
      u.id as unit_id,
      coalesce(u.title, case when w.kind = 'track' then w.title end, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
      coalesce(nullif(w.metadata->>'artistName', ''), 'Unknown Artist') as artist_name,
      case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end as album_title,
      w.year,
      coalesce(
        nullif(w.metadata->>'poster_path', ''),
        case
          when w.kind = 'album' and ae.value is not null then 'https://coverartarchive.org/release-group/' || ae.value || '/front-500'
          when nullif(w.metadata->>'albumMbid', '') is not null then 'https://coverartarchive.org/release-group/' || (w.metadata->>'albumMbid') || '/front-500'
        end
      ) as cover_url,
      coalesce(
        case when (u.metadata->>'lengthMs') ~ '^\\d+$' then (u.metadata->>'lengthMs')::int end,
        case when (w.metadata->>'lengthMs') ~ '^\\d+$' then (w.metadata->>'lengthMs')::int end,
        case when (f.facts->'mediaInfo'->>'durationSec') ~ '^\\d+(\\.\\d+)?$' then round((f.facts->'mediaInfo'->>'durationSec')::numeric * 1000)::int end
      ) as duration_ms,
      coalesce(u.metadata->>'recordingMbid', te.value) as mbid,
      case when w.kind = 'album' then ae.value else nullif(w.metadata->>'albumMbid', '') end as album_mbid,
      coalesce(w.genres, '{}'::text[]) as genres,
      ${DISC_NUM_SQL} as disc_num,
      ${TRACK_NUM_SQL} as track_num
    from file f
    join work w on w.id = f.work_id
    left join unit u on u.id = f.unit_ids[1]
    left join external_id ae on ae.work_id = w.id and w.kind = 'album' and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
    left join external_id te on te.work_id = w.id and w.kind = 'track' and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
    where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
      and ${streamable}
  `;
}

async function fetchCandidateTracks(db: pg.Pool, searchQueries: string[] = [], limit = 2000): Promise<RawLibraryTrackRow[]> {
  const tokens = [...new Set(
    searchQueries
      .flatMap((q) => normalizeSpeechQuery(q).split(' '))
      .filter((t) => t.length >= 2 && t !== 'the' && t !== 'and'),
  )].slice(0, 6);

  if (tokens.length > 0) {
    const patterns = tokens.map((t) => `%${t}%`);
    const clauses = patterns.map((_, idx) => {
      const p = `$${idx + 1}`;
      return `(coalesce(u.title, w.title, '') ilike ${p} or coalesce(w.metadata->>'artistName', '') ilike ${p} or coalesce(w.metadata->>'albumTitle', '') ilike ${p} or f.path ilike ${p} or array_to_string(coalesce(w.genres, '{}'::text[]), ' ') ilike ${p})`;
    });
    const { rows } = await db.query<RawLibraryTrackRow>(
      `${baseTrackSelectSql()} and (${clauses.join(' or ')}) order by w.added_at desc nulls last, disc_num asc, track_num asc limit $${patterns.length + 1}`,
      [...patterns, limit],
    );
    if (rows.length > 0) return rows;
  }

  const { rows } = await db.query<RawLibraryTrackRow>(
    `${baseTrackSelectSql()} order by w.added_at desc nulls last, disc_num asc, track_num asc limit $1`,
    [limit],
  );
  return rows;
}

async function findSongQueue(
  db: pg.Pool,
  songQuery: string,
  artistQuery?: string,
): Promise<{ tracks: AlexaQueueItem[]; matchedTrack: Extract<AlexaQueueItem, { kind: 'track' }> } | null> {
  const all = await fetchCandidateTracks(db, [songQuery, ...(artistQuery ? [artistQuery] : [])]);
  if (!all.length) return null;

  let best: { row: RawLibraryTrackRow; score: number } | null = null;
  for (const r of all) {
    const titleScore = scoreTextMatch(r.title, songQuery);
    if (titleScore < 45) continue;
    let total = titleScore;
    if (artistQuery) {
      const artScore = scoreTextMatch(r.artist_name, artistQuery);
      if (artScore < 40) continue;
      total = titleScore * 0.65 + artScore * 0.35 + (artScore >= 85 ? 10 : 0);
    }
    if (!best || total > best.score) best = { row: r, score: total };
  }
  if (!best) return null;

  const matched = mapTrackRow(best.row);
  // Fetch full album / artist context cleanly even on large libraries.
  const { rows: ctxRows } = await db.query<RawLibraryTrackRow>(
    `${baseTrackSelectSql()} and (w.id = $1::uuid or lower(coalesce(w.metadata->>'artistName', '')) = lower($2))
     order by (w.id = $1::uuid) desc, disc_num asc, track_num asc
     limit 60`,
    [best.row.work_id, best.row.artist_name],
  );
  const sameAlbum = ctxRows
    .filter((r) => r.work_id === best!.row.work_id && r.file_id !== best!.row.file_id)
    .sort((a, b) => a.disc_num - b.disc_num || a.track_num - b.track_num)
    .map(mapTrackRow);
  const sameArtist = ctxRows
    .filter((r) => r.work_id !== best!.row.work_id && normalizeSpeechQuery(r.artist_name) === normalizeSpeechQuery(best!.row.artist_name))
    .slice(0, 25)
    .map(mapTrackRow);
  return {
    matchedTrack: matched,
    tracks: [matched, ...sameAlbum, ...sameArtist].slice(0, MAX_QUEUE_SIZE),
  };
}

async function findArtistQueue(
  db: pg.Pool,
  artistQuery: string,
  shuffle = false,
): Promise<{ artistName: string; tracks: AlexaQueueItem[] } | null> {
  const all = await fetchCandidateTracks(db, [artistQuery]);
  const byArtist = new Map<string, { displayName: string; score: number; rows: RawLibraryTrackRow[] }>();
  for (const r of all) {
    const score = scoreTextMatch(r.artist_name, artistQuery);
    if (score < 50) continue;
    const key = normalizeSpeechQuery(r.artist_name);
    const bucket = byArtist.get(key);
    if (bucket) {
      bucket.rows.push(r);
      if (score > bucket.score) bucket.score = score;
    } else {
      byArtist.set(key, { displayName: r.artist_name, score, rows: [r] });
    }
  }
  if (byArtist.size === 0) return null;
  const best = [...byArtist.values()].sort((a, b) => b.score - a.score || b.rows.length - a.rows.length)[0]!;
  const ordered = best.rows
    .sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.disc_num - b.disc_num || a.track_num - b.track_num)
    .map(mapTrackRow);
  const tracks = (shuffle ? shuffleKeepingFirst(ordered) : ordered).slice(0, MAX_QUEUE_SIZE);
  return { artistName: best.displayName, tracks };
}

async function findAlbumQueue(
  db: pg.Pool,
  albumQuery: string,
  artistQuery?: string,
): Promise<{ albumTitle: string; artistName: string; tracks: AlexaQueueItem[] } | null> {
  const all = await fetchCandidateTracks(db, [albumQuery, ...(artistQuery ? [artistQuery] : [])]);
  const byWork = new Map<string, { title: string; artist: string; score: number; rows: RawLibraryTrackRow[] }>();
  for (const r of all) {
    if (!r.album_title) continue;
    const albScore = scoreTextMatch(r.album_title, albumQuery);
    if (albScore < 50) continue;
    let total = albScore;
    if (artistQuery) {
      const artScore = scoreTextMatch(r.artist_name, artistQuery);
      if (artScore < 40) continue;
      total = albScore * 0.7 + artScore * 0.3;
    }
    const existing = byWork.get(r.work_id);
    if (existing) {
      existing.rows.push(r);
      if (total > existing.score) existing.score = total;
    } else {
      byWork.set(r.work_id, { title: r.album_title, artist: r.artist_name, score: total, rows: [r] });
    }
  }
  if (byWork.size === 0) return null;
  const best = [...byWork.values()].sort((a, b) => b.score - a.score || b.rows.length - a.rows.length)[0]!;
  const tracks = best.rows
    .sort((a, b) => a.disc_num - b.disc_num || a.track_num - b.track_num)
    .map(mapTrackRow)
    .slice(0, MAX_QUEUE_SIZE);
  return { albumTitle: best.title, artistName: best.artist, tracks };
}

async function findAccessiblePlaylists(
  db: pg.Pool,
  userId: string | null,
): Promise<Array<{ id: string; title: string; owner_id: string | null; collaborative: boolean; is_shared: boolean }>> {
  const { rows } = await db.query<{ id: string; title: string; owner_id: string | null; collaborative: boolean; is_shared: boolean }>(
    `select p.id, p.title, p.owner_id, p.collaborative, p.is_shared
       from music_playlist p
      where p.is_shared = true
         or ($1::uuid is not null and (
              p.owner_id = $1::uuid
              or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1::uuid)
            ))
      order by p.pinned desc, p.updated_at desc
      limit 200`,
    [userId],
  );
  return rows;
}

async function findEditablePlaylists(
  db: pg.Pool,
  userId: string | null,
  isAdmin: boolean,
): Promise<Array<{ id: string; title: string }>> {
  if (isAdmin) {
    const { rows } = await db.query<{ id: string; title: string }>(
      `select id, title from music_playlist order by pinned desc, updated_at desc limit 200`,
    );
    return rows;
  }
  const { rows } = await db.query<{ id: string; title: string }>(
    `select p.id, p.title
       from music_playlist p
      where (p.is_shared = true and p.collaborative = true)
         or ($1::uuid is not null and (
              p.owner_id = $1::uuid
              or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1::uuid and m.role = 'editor')
            ))
      order by p.pinned desc, p.updated_at desc
      limit 200`,
    [userId],
  );
  return rows;
}

async function findPlaylistQueue(
  db: pg.Pool,
  playlistQuery: string,
  userId: string | null,
  shuffle = false,
): Promise<{ playlistId: string; title: string; tracks: AlexaQueueItem[] } | null> {
  const playlists = await findAccessiblePlaylists(db, userId);
  let best: { pl: (typeof playlists)[number]; score: number } | null = null;
  for (const pl of playlists) {
    const score = scoreTextMatch(pl.title, playlistQuery);
    if (score >= 48 && (!best || score > best.score)) best = { pl, score };
  }
  if (!best) return null;
  const streamable = streamableAudioSql('f');
  const { rows } = await db.query<RawLibraryTrackRow>(
    `select
       f.id as file_id,
       f.work_id,
       u.id as unit_id,
       coalesce(pt.title, u.title, w.title) as title,
       coalesce(pt.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
       coalesce(pt.album_title, case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end) as album_title,
       w.year,
       coalesce(pt.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
       coalesce(pt.duration_ms, case when (u.metadata->>'lengthMs') ~ '^\\d+$' then (u.metadata->>'lengthMs')::int end) as duration_ms,
       pt.mbid,
       pt.album_mbid,
       coalesce(w.genres, '{}'::text[]) as genres,
       1 as disc_num,
       pt.position as track_num
     from music_playlist_track pt
     join file f on f.id = pt.file_id
     join work w on w.id = f.work_id
     left join unit u on u.id = f.unit_ids[1]
     where pt.playlist_id = $1
       and w.status = 'active' and ${streamable}
     order by pt.position asc, pt.added_at asc
     limit $2`,
    [best.pl.id, MAX_QUEUE_SIZE],
  );
  const mapped = rows.map(mapTrackRow);
  const tracks = shuffle ? shuffleKeepingFirst(mapped) : mapped;
  return { playlistId: best.pl.id, title: best.pl.title, tracks };
}

async function findGenreQueue(db: pg.Pool, genreQuery: string): Promise<{ genreLabel: string; tracks: AlexaQueueItem[] } | null> {
  const terms = expandGenreTerms(genreQuery);
  const all = await fetchCandidateTracks(db, terms);
  const matched = all.filter((r) => {
    const genres = (r.genres ?? []).map((g) => g.toLowerCase());
    return genres.some((g) => terms.some((t) => g === t || g.includes(t) || normalizeSpeechQuery(g) === normalizeSpeechQuery(t)));
  });
  if (!matched.length) return null;
  const interleaved = interleaveRadioTracks(shuffleKeepingFirst(matched.map(mapTrackRow)), MAX_QUEUE_SIZE);
  return { genreLabel: genreQuery.trim(), tracks: interleaved };
}

async function findDecadeQueue(db: pg.Pool, startYear: number, endYear: number): Promise<AlexaQueueItem[]> {
  const { rows } = await db.query<RawLibraryTrackRow>(
    `${baseTrackSelectSql()} and w.year between $1 and $2 order by random() limit 150`,
    [startYear, endYear],
  );
  return interleaveRadioTracks(rows.map(mapTrackRow), MAX_QUEUE_SIZE);
}

async function findFavoritesQueue(db: pg.Pool, ownerKey: string, shuffle = false): Promise<AlexaQueueItem[]> {
  const streamable = streamableAudioSql('f');
  const { rows } = await db.query<RawLibraryTrackRow>(
    `select
       f.id as file_id,
       f.work_id,
       u.id as unit_id,
       coalesce(ml.title, u.title, w.title) as title,
       coalesce(ml.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
       coalesce(ml.album_title, case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end) as album_title,
       w.year,
       coalesce(ml.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
       coalesce(ml.duration_ms, case when (u.metadata->>'lengthMs') ~ '^\\d+$' then (u.metadata->>'lengthMs')::int end) as duration_ms,
       ml.mbid,
       ml.album_mbid,
       coalesce(w.genres, '{}'::text[]) as genres,
       1 as disc_num,
       1 as track_num
     from music_like ml
     join file f on f.id = ml.file_id
     join work w on w.id = f.work_id
     left join unit u on u.id = f.unit_ids[1]
     where ml.owner_key = $1 and ml.kind = 'track' and ml.file_id is not null
       and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
       and ${streamable}
     order by ml.created_at desc
     limit $2`,
    [ownerKey, MAX_QUEUE_SIZE],
  );
  const mapped = rows.map(mapTrackRow);
  return shuffle ? shuffleKeepingFirst(mapped) : mapped;
}

async function findRecentlyAddedQueue(db: pg.Pool): Promise<AlexaQueueItem[]> {
  const { rows } = await db.query<RawLibraryTrackRow>(
    `${baseTrackSelectSql()} order by w.added_at desc, disc_num asc, track_num asc limit $1`,
    [MAX_QUEUE_SIZE],
  );
  return rows.map(mapTrackRow);
}

async function findMostPlayedQueue(db: pg.Pool, userId: string | null): Promise<AlexaQueueItem[]> {
  const streamable = streamableAudioSql('f');
  const { rows } = await db.query<RawLibraryTrackRow>(
    `with counts as (
       select h.work_id, h.unit_id, count(*)::int as plays
         from play_history h
        where h.media_type = 'track' and h.work_id is not null
          and ($1::text is null or h.account = ('muse:' || $1::text) or h.source <> 'muse_player')
        group by h.work_id, h.unit_id
     )
     select
       f.id as file_id,
       w.id as work_id,
       u.id as unit_id,
       coalesce(u.title, case when w.kind = 'track' then w.title end, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
       coalesce(nullif(w.metadata->>'artistName', ''), 'Unknown Artist') as artist_name,
       case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end as album_title,
       w.year,
       coalesce(
         nullif(w.metadata->>'poster_path', ''),
         case when w.kind = 'album' and ae.value is not null then 'https://coverartarchive.org/release-group/' || ae.value || '/front-500' end
       ) as cover_url,
       coalesce(case when (u.metadata->>'lengthMs') ~ '^\\d+$' then (u.metadata->>'lengthMs')::int end, case when (w.metadata->>'lengthMs') ~ '^\\d+$' then (w.metadata->>'lengthMs')::int end) as duration_ms,
       coalesce(u.metadata->>'recordingMbid', te.value) as mbid,
       case when w.kind = 'album' then ae.value else nullif(w.metadata->>'albumMbid', '') end as album_mbid,
       coalesce(w.genres, '{}'::text[]) as genres,
       ${DISC_NUM_SQL} as disc_num,
       ${TRACK_NUM_SQL} as track_num
     from counts c
     join file f on f.work_id = c.work_id and (c.unit_id is null or c.unit_id = f.unit_ids[1])
     join work w on w.id = f.work_id
     left join unit u on u.id = f.unit_ids[1]
     left join external_id ae on ae.work_id = w.id and w.kind = 'album' and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
     left join external_id te on te.work_id = w.id and w.kind = 'track' and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
     where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable}
     order by c.plays desc, w.added_at desc
     limit $2`,
    [userId, MAX_QUEUE_SIZE],
  );
  return rows.map(mapTrackRow);
}

async function findRadioStation(
  db: pg.Pool,
  stationQuery: string,
  ownerKey: string,
): Promise<Extract<AlexaQueueItem, { kind: 'radio' }> | null> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    stream_url: string;
    favicon: string | null;
    country: string | null;
    tags: string[] | null;
  }>(
    `select id, name, stream_url, favicon, country, tags
       from music_radio_station
      where user_id = $1 or user_id = 'local'
      order by created_at desc
      limit 100`,
    [ownerKey],
  );
  if (!rows.length) return null;
  if (!stationQuery.trim()) {
    const first = rows[0]!;
    return {
      kind: 'radio',
      stationId: first.id,
      title: first.name,
      artist: first.country ? `Live Radio · ${first.country}` : 'Live Radio',
      album: null,
      streamUrl: first.stream_url,
      coverUrl: first.favicon,
    };
  }
  let best: { r: (typeof rows)[number]; score: number } | null = null;
  for (const r of rows) {
    let score = scoreTextMatch(r.name, stationQuery);
    for (const tag of r.tags ?? []) {
      score = Math.max(score, scoreTextMatch(tag, stationQuery) - 10);
    }
    if (score >= 50 && (!best || score > best.score)) best = { r, score };
  }
  if (!best) return null;
  return {
    kind: 'radio',
    stationId: best.r.id,
    title: best.r.name,
    artist: best.r.country ? `Live Radio · ${best.r.country}` : 'Live Radio',
    album: null,
    streamUrl: best.r.stream_url,
    coverUrl: best.r.favicon,
  };
}

async function findRandomMixQueue(db: pg.Pool): Promise<AlexaQueueItem[]> {
  const { rows } = await db.query<RawLibraryTrackRow>(
    `${baseTrackSelectSql()} order by random() limit 150`,
  );
  return interleaveRadioTracks(rows.map(mapTrackRow), MAX_QUEUE_SIZE);
}

async function findSimilarQueue(
  db: pg.Pool,
  seed: Extract<AlexaQueueItem, { kind: 'track' }>,
): Promise<AlexaQueueItem[]> {
  const { rows: [seedWork] } = await db.query<{ genres: string[] | null; year: number | null }>(
    `select genres, year from work where id = $1`,
    [seed.workId],
  );
  const seedGenres = new Set((seedWork?.genres ?? []).map((g) => g.toLowerCase()));
  const seedYear = seedWork?.year ?? seed.year;
  const seedArtistNorm = normalizeSpeechQuery(seed.artist);

  const all = await fetchCandidateTracks(db);
  const scored: Array<{ item: Extract<AlexaQueueItem, { kind: 'track' }>; score: number }> = [];
  for (const r of all) {
    if (r.file_id === seed.fileId) continue;
    let score = 0;
    const gList = (r.genres ?? []).map((g) => g.toLowerCase());
    for (const g of gList) {
      if (seedGenres.has(g)) score += 30;
    }
    if (normalizeSpeechQuery(r.artist_name) === seedArtistNorm) score += 22;
    if (seedYear && r.year && Math.abs(r.year - seedYear) <= 6) score += 12;
    if (score > 0) scored.push({ item: mapTrackRow(r), score: score + Math.random() * 10 });
  }
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, 120).map((s) => s.item);
  if (chosen.length === 0) return findRandomMixQueue(db);
  return interleaveRadioTracks(chosen, MAX_QUEUE_SIZE);
}

// ---------- 7. Core Alexa Request Dispatcher ----------

export function createAlexaHandlers(db: pg.Pool, opts: { allowLoopbackSpeakers?: boolean } = {}) {
  async function resolvePublicHttpsOrigin(req?: FastifyRequest): Promise<string> {
    const [meta, savedPublic] = await Promise.all([
      getSetting<Partial<StoredRemoteAccessMeta>>(db, 'music.remote.config'),
      getSetting<string>(db, 'publicUrl'),
    ]);
    const configured = resolveEffectivePublicUrl(meta, savedPublic);
    if (configured.startsWith('https://')) return configured;
    if (req) {
      const proto = typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0]?.trim().toLowerCase()
        : '';
      const fwdHost = typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
        : (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
      if (proto === 'https' && fwdHost) {
        return `https://${fwdHost}`.replace(/\/+$/, '');
      }
    }
    return '';
  }

  async function updateListeningState(
    userId: string | null,
    item: AlexaQueueItem | null,
    isPlaying: boolean,
    offsetMs = 0,
  ): Promise<void> {
    if (!userId) return;
    try {
      if (!item || !isPlaying) {
        await db.query(`update music_listening_state set is_playing = false, updated_at = now() where user_id = $1`, [userId]);
        return;
      }
      await db.query(
        `insert into music_listening_state
           (user_id, title, artist_name, album_title, cover_url, file_id, mbid, progress_sec, duration_sec, is_playing, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, now())
         on conflict (user_id) do update set
           title = excluded.title,
           artist_name = excluded.artist_name,
           album_title = excluded.album_title,
           cover_url = excluded.cover_url,
           file_id = excluded.file_id,
           mbid = excluded.mbid,
           progress_sec = excluded.progress_sec,
           duration_sec = excluded.duration_sec,
           is_playing = true,
           updated_at = now()`,
        [
          userId,
          item.title,
          item.artist,
          item.album,
          item.coverUrl,
          item.kind === 'track' ? item.fileId : null,
          item.kind === 'track' ? item.mbid : null,
          Math.max(0, offsetMs / 1000),
          item.kind === 'track' && item.durationMs ? item.durationMs / 1000 : null,
        ],
      );
      publish('activity', { kind: 'music-listening', userId, active: true });
    } catch { /* non-fatal */ }
  }

  async function scrobbleAlexaTrack(
    cfg: StoredAlexaConfig,
    linked: { userId: string | null; username: string },
    item: AlexaQueueItem,
    listenedMs: number,
  ): Promise<void> {
    if (!cfg.scrobblePlays || item.kind !== 'track') return;
    const minListen = Math.min(30_000, Math.max(10_000, Math.round((item.durationMs ?? 60_000) * 0.5)));
    if (listenedMs > 0 && listenedMs < minListen) return;
    try {
      const account = linked.userId ? `muse:${linked.userId}` : 'muse:local';
      const sessionId = `alexa:${item.fileId}:${Date.now()}:${randomBytes(3).toString('hex')}`;
      const durationMs = item.durationMs ?? (listenedMs > 0 ? listenedMs : 180_000);
      const effectiveMs = listenedMs > 0 ? listenedMs : durationMs;
      await db.query(
        `insert into play_event (
           server_id, session, item_key, account, account_name, media_type,
           title, show_title, album_title, work_id, unit_id,
           state, position_ms, duration_ms, watched_ms, decision, player, source, at
         ) values (
           null, $1, $2, $3, $4, 'track',
           $5, $6, $7, $8, $9,
           'stopped', $10, $11, $12, 'alexa', $13::jsonb, 'muse_player', now()
         )
         on conflict (account, session) where source = 'muse_player' do nothing`,
        [
          sessionId,
          `file:${item.fileId}`,
          account,
          linked.username,
          item.title,
          item.artist,
          item.album,
          item.workId,
          item.unitId,
          effectiveMs,
          durationMs,
          effectiveMs,
          JSON.stringify({ title: 'Amazon Alexa', product: 'MUSE Alexa Skill' }),
        ],
      );
      await refreshPlays(db);
    } catch { /* non-fatal scrobble */ }
  }

  async function startQueuePlayback(params: {
    cfg: StoredAlexaConfig;
    baseUrl: string;
    deviceId: string;
    tracks: AlexaQueueItem[];
    contextLabel: string;
    speech: string;
    shuffle?: boolean;
    loopMode?: AlexaLoopMode;
    silent?: boolean;
  }): Promise<AlexaResponse> {
    if (!params.baseUrl) {
      return speakResponse(
        'Muse Music needs a public HTTPS Remote Access URL before Alexa can stream audio. Open Muse Remote Access settings and configure your Cloudflare Tunnel, Tailscale Funnel, or HTTPS domain.',
        { cardTitle: 'HTTPS Remote Access Required' },
      );
    }
    const queue = params.tracks.slice(0, MAX_QUEUE_SIZE);
    const first = queue[0];
    if (!first) {
      return speakResponse('I could not find any playable tracks for that request.', { shouldEndSession: false });
    }
    const token = makeStreamInstanceToken(0);
    const session: AlexaSessionState = {
      deviceId: params.deviceId,
      queue,
      originalQueue: queue,
      queueIndex: 0,
      offsetMs: 0,
      shuffle: Boolean(params.shuffle),
      loopMode: params.loopMode ?? 'off',
      contextLabel: params.contextLabel,
      currentToken: token,
      enqueuedToken: null,
      isPlaying: true,
      consecutiveFailures: 0,
      updatedAt: new Date().toISOString(),
    };
    await saveSession(db, session);
    const directive = buildAudioPlayerPlayDirective({
      playBehavior: 'REPLACE_ALL',
      url: buildStreamUrl(params.baseUrl, first, params.cfg),
      token,
      offsetInMilliseconds: 0,
      item: first,
    });
    if (params.silent) return directiveOnlyResponse([directive]);
    return speakResponse(params.speech, {
      shouldEndSession: true,
      cardTitle: `${first.title} — ${first.artist}`,
      cardContent: first.album ? `${first.artist} · ${first.album}` : first.artist,
      cardImage: first.coverUrl,
      directives: [directive],
    });
  }

  function nextTrackIndex(session: AlexaSessionState): number | null {
    if (!session.queue.length) return null;
    if (session.loopMode === 'one') return session.queueIndex;
    if (session.queueIndex + 1 < session.queue.length) return session.queueIndex + 1;
    if (session.loopMode === 'all') return 0;
    return null;
  }

  async function handleAlexaEnvelope(
    envelope: AlexaRequestEnvelope,
    cfg: StoredAlexaConfig,
    req?: FastifyRequest,
    optsOverride?: { forceBaseUrl?: string; dryRun?: boolean },
  ): Promise<{ response: AlexaResponse; matchedIntent: string | null; trackSummary: string | null }> {
    const reqType = envelope.request?.type ?? '';
    const deviceId = envelope.context?.System?.device?.deviceId?.trim() || 'default';
    const baseUrl = optsOverride?.forceBaseUrl ?? (await resolvePublicHttpsOrigin(req));
    const linked = await resolveLinkedUser(db, cfg);
    const audioCtx = envelope.context?.AudioPlayer;

    // --- 1. Lifecycle & System Events ---
    if (reqType === 'SessionEndedRequest') {
      return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
    }

    if (reqType === 'System.ExceptionEncountered') {
      const errMsg = envelope.request.error?.message || envelope.request.error?.type || 'Alexa system exception';
      await recordAlexaActivity(db, { deviceId, requestType: reqType, ok: false, error: errMsg });
      return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
    }

    // --- 2. AudioPlayer Background Events (No speech allowed per Amazon spec) ---
    if (reqType === 'AudioPlayer.PlaybackStarted') {
      const session = await loadSession(db, deviceId);
      const token = envelope.request.token ?? audioCtx?.token ?? null;
      let summary: string | null = null;
      if (session) {
        if (token && session.enqueuedToken && token === session.enqueuedToken) {
          const nextIdx = nextTrackIndex(session);
          if (nextIdx !== null) session.queueIndex = nextIdx;
          session.currentToken = token;
          session.enqueuedToken = null;
          session.offsetMs = 0;
        } else if (token) {
          session.currentToken = token;
        }
        session.isPlaying = true;
        session.consecutiveFailures = 0;
        await saveSession(db, session);
        const cur = session.queue[session.queueIndex] ?? null;
        if (cur) {
          summary = `${cur.title} — ${cur.artist}`;
          await updateListeningState(linked.userId, cur, true, envelope.request.offsetInMilliseconds ?? 0);
        }
      }
      await recordAlexaActivity(db, { deviceId, requestType: reqType, trackSummary: summary });
      return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: summary };
    }

    if (reqType === 'AudioPlayer.PlaybackNearlyFinished') {
      const session = await loadSession(db, deviceId);
      const prevToken = envelope.request.token ?? audioCtx?.token ?? session?.currentToken ?? null;
      if (!session || !baseUrl || !prevToken) {
        return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
      }
      const curItem = session.queue[session.queueIndex];
      // Live radio streams don't enqueue a next track
      if (curItem?.kind === 'radio') {
        return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
      }
      const nextIdx = nextTrackIndex(session);
      if (nextIdx === null) {
        return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
      }
      const nextItem = session.queue[nextIdx];
      if (!nextItem) return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
      const enqueuedToken = makeStreamInstanceToken(nextIdx);
      session.enqueuedToken = enqueuedToken;
      await saveSession(db, session);
      const directive = buildAudioPlayerPlayDirective({
        playBehavior: 'ENQUEUE',
        url: buildStreamUrl(baseUrl, nextItem, cfg),
        token: enqueuedToken,
        expectedPreviousToken: prevToken,
        offsetInMilliseconds: 0,
        item: nextItem,
      });
      return {
        response: directiveOnlyResponse([directive]),
        matchedIntent: null,
        trackSummary: `Enqueued: ${nextItem.title} — ${nextItem.artist}`,
      };
    }

    if (reqType === 'AudioPlayer.PlaybackStopped') {
      const session = await loadSession(db, deviceId);
      if (session) {
        if (typeof envelope.request.offsetInMilliseconds === 'number') {
          session.offsetMs = Math.max(0, Math.round(envelope.request.offsetInMilliseconds));
        }
        session.isPlaying = false;
        await saveSession(db, session);
        await updateListeningState(linked.userId, null, false);
      }
      return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
    }

    if (reqType === 'AudioPlayer.PlaybackFinished') {
      const session = await loadSession(db, deviceId);
      let summary: string | null = null;
      if (session) {
        const finishedItem = session.queue[session.queueIndex];
        if (finishedItem) {
          summary = `${finishedItem.title} — ${finishedItem.artist}`;
          await scrobbleAlexaTrack(cfg, linked, finishedItem, envelope.request.offsetInMilliseconds ?? (finishedItem.kind === 'track' ? finishedItem.durationMs ?? 0 : 0));
        }
        if (!session.enqueuedToken) {
          session.isPlaying = false;
          session.offsetMs = 0;
          await saveSession(db, session);
          await updateListeningState(linked.userId, null, false);
        }
      }
      await recordAlexaActivity(db, { deviceId, requestType: reqType, trackSummary: summary });
      return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: summary };
    }

    if (reqType === 'AudioPlayer.PlaybackFailed') {
      const session = await loadSession(db, deviceId);
      const errMsg = envelope.request.error?.message || envelope.request.error?.type || 'Playback failed';
      await recordAlexaActivity(db, { deviceId, requestType: reqType, ok: false, error: errMsg });
      if (!session || !baseUrl) {
        return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
      }
      session.consecutiveFailures += 1;
      const nextIdx = session.consecutiveFailures < MAX_CONSECUTIVE_FAILURES ? nextTrackIndex(session) : null;
      if (nextIdx !== null && nextIdx !== session.queueIndex) {
        session.queueIndex = nextIdx;
        session.offsetMs = 0;
        const nextItem = session.queue[nextIdx]!;
        const token = makeStreamInstanceToken(nextIdx);
        session.currentToken = token;
        session.enqueuedToken = null;
        await saveSession(db, session);
        return {
          response: directiveOnlyResponse([
            buildAudioPlayerPlayDirective({
              playBehavior: 'REPLACE_ALL',
              url: buildStreamUrl(baseUrl, nextItem, cfg),
              token,
              offsetInMilliseconds: 0,
              item: nextItem,
            }),
          ]),
          matchedIntent: null,
          trackSummary: `Skipped after failure to: ${nextItem.title}`,
        };
      }
      session.isPlaying = false;
      await saveSession(db, session);
      return { response: directiveOnlyResponse(), matchedIntent: null, trackSummary: null };
    }

    // --- 3. Hardware PlaybackController Buttons (Echo Show / Remote) ---
    if (reqType.startsWith('PlaybackController.')) {
      const session = await loadSession(db, deviceId);
      if (reqType === 'PlaybackController.PauseCommandIssued') {
        if (session) {
          session.isPlaying = false;
          if (typeof audioCtx?.offsetInMilliseconds === 'number') session.offsetMs = audioCtx.offsetInMilliseconds;
          await saveSession(db, session);
          await updateListeningState(linked.userId, null, false);
        }
        return { response: directiveOnlyResponse([{ type: 'AudioPlayer.Stop' }]), matchedIntent: reqType, trackSummary: null };
      }
      if (!session || !session.queue.length || !baseUrl) {
        return { response: directiveOnlyResponse(), matchedIntent: reqType, trackSummary: null };
      }
      if (reqType === 'PlaybackController.PlayCommandIssued') {
        const cur = session.queue[session.queueIndex] ?? session.queue[0]!;
        const token = makeStreamInstanceToken(session.queueIndex);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        return {
          response: directiveOnlyResponse([
            buildAudioPlayerPlayDirective({
              playBehavior: 'REPLACE_ALL',
              url: buildStreamUrl(baseUrl, cur, cfg),
              token,
              offsetInMilliseconds: cur.kind === 'radio' ? 0 : session.offsetMs,
              item: cur,
            }),
          ]),
          matchedIntent: reqType,
          trackSummary: `${cur.title} — ${cur.artist}`,
        };
      }
      if (reqType === 'PlaybackController.NextCommandIssued') {
        const nextIdx = nextTrackIndex(session);
        if (nextIdx === null) return { response: directiveOnlyResponse([{ type: 'AudioPlayer.Stop' }]), matchedIntent: reqType, trackSummary: null };
        session.queueIndex = nextIdx;
        session.offsetMs = 0;
        const item = session.queue[nextIdx]!;
        const token = makeStreamInstanceToken(nextIdx);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        return {
          response: directiveOnlyResponse([
            buildAudioPlayerPlayDirective({
              playBehavior: 'REPLACE_ALL',
              url: buildStreamUrl(baseUrl, item, cfg),
              token,
              offsetInMilliseconds: 0,
              item,
            }),
          ]),
          matchedIntent: reqType,
          trackSummary: `${item.title} — ${item.artist}`,
        };
      }
      if (reqType === 'PlaybackController.PreviousCommandIssued') {
        const prevIdx = (audioCtx?.offsetInMilliseconds ?? session.offsetMs) > 10_000
          ? session.queueIndex
          : Math.max(0, session.queueIndex - 1);
        session.queueIndex = prevIdx;
        session.offsetMs = 0;
        const item = session.queue[prevIdx]!;
        const token = makeStreamInstanceToken(prevIdx);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        return {
          response: directiveOnlyResponse([
            buildAudioPlayerPlayDirective({
              playBehavior: 'REPLACE_ALL',
              url: buildStreamUrl(baseUrl, item, cfg),
              token,
              offsetInMilliseconds: 0,
              item,
            }),
          ]),
          matchedIntent: reqType,
          trackSummary: `${item.title} — ${item.artist}`,
        };
      }
      return { response: directiveOnlyResponse(), matchedIntent: reqType, trackSummary: null };
    }

    // --- 4. LaunchRequest ---
    if (reqType === 'LaunchRequest') {
      const speech = 'Welcome to Muse Music. You can ask me to play a song, artist, album, playlist, genre, decade, live radio, or your liked songs. What would you like to hear?';
      const resp = speakResponse(speech, {
        shouldEndSession: false,
        reprompt: 'Try saying, play my liked songs, play an artist, or shuffle my library.',
        cardTitle: 'Muse Music',
      });
      await recordAlexaActivity(db, { deviceId, requestType: reqType, speech });
      return { response: resp, matchedIntent: 'LaunchRequest', trackSummary: null };
    }

    // --- 5. IntentRequest ---
    if (reqType !== 'IntentRequest' || !envelope.request.intent?.name) {
      return {
        response: speakResponse('Sorry, I did not understand that request from Alexa.', { shouldEndSession: true }),
        matchedIntent: null,
        trackSummary: null,
      };
    }

    const intent = envelope.request.intent;
    const name = intent.name;
    const flatSlots: Record<string, string> = {};
    for (const [k] of Object.entries(intent.slots ?? {})) {
      const val = getSlotValue(intent, k);
      if (val) flatSlots[k] = val;
    }

    let response: AlexaResponse;
    let trackSummary: string | null = null;

    switch (name) {
      case 'PlaySongIntent': {
        const song = getSlotValue(intent, 'Song');
        const artist = getSlotValue(intent, 'Artist');
        if (!song) {
          response = speakResponse('Which song would you like me to play?', { shouldEndSession: false, reprompt: 'Say the name of a song in your Muse library.' });
          break;
        }
        const found = await findSongQueue(db, song, artist || undefined);
        if (!found) {
          response = speakResponse(
            artist ? `I couldn't find ${song} by ${artist} in your Muse library.` : `I couldn't find the song ${song} in your Muse library.`,
            { shouldEndSession: false, reprompt: 'Try asking for another song, artist, or playlist.' },
          );
          break;
        }
        trackSummary = `${found.matchedTrack.title} — ${found.matchedTrack.artist}`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks: found.tracks,
          contextLabel: `${found.matchedTrack.title} by ${found.matchedTrack.artist}`,
          speech: `Playing ${found.matchedTrack.title} by ${found.matchedTrack.artist}.`,
        });
        break;
      }

      case 'PlayArtistIntent': {
        const artist = getSlotValue(intent, 'Artist');
        const shuffle = Boolean(getSlotValue(intent, 'ShuffleMode'));
        if (!artist) {
          response = speakResponse('Which artist would you like to hear?', { shouldEndSession: false });
          break;
        }
        const found = await findArtistQueue(db, artist, shuffle);
        if (!found || !found.tracks.length) {
          response = speakResponse(`I couldn't find any tracks by ${artist} in your Muse library.`, { shouldEndSession: false });
          break;
        }
        trackSummary = `${found.tracks[0]!.title} — ${found.artistName}`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks: found.tracks,
          contextLabel: `artist ${found.artistName}`,
          shuffle,
          speech: shuffle ? `Shuffling ${found.artistName}.` : `Playing ${found.artistName}.`,
        });
        break;
      }

      case 'PlayAlbumIntent': {
        const album = getSlotValue(intent, 'Album');
        const artist = getSlotValue(intent, 'Artist');
        if (!album) {
          response = speakResponse('Which album would you like to hear?', { shouldEndSession: false });
          break;
        }
        const found = await findAlbumQueue(db, album, artist || undefined);
        if (!found || !found.tracks.length) {
          response = speakResponse(
            artist ? `I couldn't find the album ${album} by ${artist} in your Muse library.` : `I couldn't find the album ${album} in your Muse library.`,
            { shouldEndSession: false },
          );
          break;
        }
        trackSummary = `${found.albumTitle} — ${found.artistName}`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks: found.tracks,
          contextLabel: `album ${found.albumTitle}`,
          speech: `Playing the album ${found.albumTitle} by ${found.artistName}.`,
        });
        break;
      }

      case 'PlayPlaylistIntent': {
        const playlist = getSlotValue(intent, 'Playlist');
        const shuffle = Boolean(getSlotValue(intent, 'ShuffleMode'));
        if (!playlist) {
          response = speakResponse('Which playlist would you like to play?', { shouldEndSession: false });
          break;
        }
        const found = await findPlaylistQueue(db, playlist, linked.userId, shuffle);
        if (!found) {
          response = speakResponse(`I couldn't find a playlist named ${playlist}.`, { shouldEndSession: false });
          break;
        }
        if (!found.tracks.length) {
          response = speakResponse(`Your playlist ${found.title} doesn't have any local audio tracks yet.`, { shouldEndSession: true });
          break;
        }
        trackSummary = `Playlist: ${found.title} (${found.tracks.length} tracks)`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks: found.tracks,
          contextLabel: `playlist ${found.title}`,
          shuffle,
          speech: shuffle ? `Shuffling your playlist ${found.title}.` : `Playing your playlist ${found.title}.`,
        });
        break;
      }

      case 'PlayGenreIntent': {
        const genre = getSlotValue(intent, 'Genre');
        if (!genre) {
          response = speakResponse('What genre would you like to listen to?', { shouldEndSession: false });
          break;
        }
        const decadeCheck = parseSpokenDecade(genre);
        if (decadeCheck) {
          const dTracks = await findDecadeQueue(db, decadeCheck.startYear, decadeCheck.endYear);
          if (!dTracks.length) {
            response = speakResponse(`I couldn't find any music from the ${decadeCheck.label} in your library.`, { shouldEndSession: false });
            break;
          }
          trackSummary = `${decadeCheck.label} mix (${dTracks.length} tracks)`;
          response = await startQueuePlayback({
            cfg,
            baseUrl,
            deviceId,
            tracks: dTracks,
            contextLabel: `${decadeCheck.label} music`,
            shuffle: true,
            speech: `Playing music from the ${decadeCheck.label}.`,
          });
          break;
        }
        const found = await findGenreQueue(db, genre);
        if (!found || !found.tracks.length) {
          response = speakResponse(`I couldn't find any ${genre} music in your Muse library.`, { shouldEndSession: false });
          break;
        }
        trackSummary = `${found.genreLabel} mix (${found.tracks.length} tracks)`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks: found.tracks,
          contextLabel: `${found.genreLabel} music`,
          shuffle: true,
          speech: `Playing ${found.genreLabel} music from your library.`,
        });
        break;
      }

      case 'PlayDecadeIntent': {
        const decadeRaw = getSlotValue(intent, 'Decade');
        const parsed = parseSpokenDecade(decadeRaw);
        if (!parsed) {
          response = speakResponse('Which decade would you like to hear, like the eighties or nineties?', { shouldEndSession: false });
          break;
        }
        const tracks = await findDecadeQueue(db, parsed.startYear, parsed.endYear);
        if (!tracks.length) {
          response = speakResponse(`I couldn't find any tracks from the ${parsed.label} in your Muse library.`, { shouldEndSession: false });
          break;
        }
        trackSummary = `${parsed.label} mix (${tracks.length} tracks)`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks,
          contextLabel: `${parsed.label} music`,
          shuffle: true,
          speech: `Playing music from the ${parsed.label}.`,
        });
        break;
      }

      case 'PlayFavoritesIntent': {
        const shuffle = Boolean(getSlotValue(intent, 'ShuffleMode'));
        const tracks = await findFavoritesQueue(db, linked.ownerKey, shuffle);
        if (!tracks.length) {
          response = speakResponse('You do not have any liked songs in your Muse library yet. While listening, you can say, like this song.', { shouldEndSession: true });
          break;
        }
        trackSummary = `Liked Songs (${tracks.length} tracks)`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks,
          contextLabel: 'your liked songs',
          shuffle,
          speech: shuffle ? 'Shuffling your liked songs.' : 'Playing your liked songs.',
        });
        break;
      }

      case 'PlayRecentlyAddedIntent': {
        const tracks = await findRecentlyAddedQueue(db);
        if (!tracks.length) {
          response = speakResponse('Your Muse music library does not have any playable audio files yet.', { shouldEndSession: true });
          break;
        }
        trackSummary = `Recently Added (${tracks[0]!.title} — ${tracks[0]!.artist})`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks,
          contextLabel: 'recently added music',
          speech: `Playing your recently added music, starting with ${tracks[0]!.title} by ${tracks[0]!.artist}.`,
        });
        break;
      }

      case 'PlayMostPlayedIntent': {
        let tracks = await findMostPlayedQueue(db, linked.userId);
        let fallbackNote = '';
        if (!tracks.length) {
          tracks = await findFavoritesQueue(db, linked.ownerKey, false);
          if (tracks.length) fallbackNote = 'You do not have play history yet, so here are your liked songs.';
          else {
            tracks = await findRandomMixQueue(db);
            fallbackNote = 'You do not have play history yet, so here is a mix from your library.';
          }
        }
        if (!tracks.length) {
          response = speakResponse('Your Muse library has no playable tracks yet.', { shouldEndSession: true });
          break;
        }
        trackSummary = `Top Songs (${tracks[0]!.title} — ${tracks[0]!.artist})`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks,
          contextLabel: 'your most played songs',
          speech: fallbackNote || 'Playing your most played songs.',
        });
        break;
      }

      case 'PlayRadioIntent': {
        const stationQuery = getSlotValue(intent, 'Station');
        const station = await findRadioStation(db, stationQuery, linked.ownerKey);
        if (station) {
          trackSummary = `Radio: ${station.title}`;
          response = await startQueuePlayback({
            cfg,
            baseUrl,
            deviceId,
            tracks: [station],
            contextLabel: `radio station ${station.title}`,
            speech: `Tuning in to ${station.title}.`,
          });
          break;
        }
        // Fallback: build a library artist or genre radio mix if they asked for e.g. "Radiohead radio" or "Jazz radio"
        if (stationQuery) {
          const artistMatch = await findArtistQueue(db, stationQuery, true);
          if (artistMatch && artistMatch.tracks[0]?.kind === 'track') {
            const similar = await findSimilarQueue(db, artistMatch.tracks[0]);
            const radioMix = interleaveRadioTracks(
              [...artistMatch.tracks.slice(0, 10), ...similar] as Array<Extract<AlexaQueueItem, { kind: 'track' }>>,
              MAX_QUEUE_SIZE,
            );
            trackSummary = `${artistMatch.artistName} Radio`;
            response = await startQueuePlayback({
              cfg,
              baseUrl,
              deviceId,
              tracks: radioMix,
              contextLabel: `${artistMatch.artistName} radio`,
              shuffle: true,
              speech: `Starting ${artistMatch.artistName} radio from your library.`,
            });
            break;
          }
          const genreMatch = await findGenreQueue(db, stationQuery);
          if (genreMatch) {
            trackSummary = `${genreMatch.genreLabel} Radio`;
            response = await startQueuePlayback({
              cfg,
              baseUrl,
              deviceId,
              tracks: genreMatch.tracks,
              contextLabel: `${genreMatch.genreLabel} radio`,
              shuffle: true,
              speech: `Starting ${genreMatch.genreLabel} radio from your library.`,
            });
            break;
          }
        }
        response = speakResponse(
          stationQuery
            ? `I couldn't find a saved radio station or library radio matching ${stationQuery}.`
            : 'You do not have any saved radio stations in Muse yet.',
          { shouldEndSession: false },
        );
        break;
      }

      case 'PlayRandomIntent': {
        const tracks = await findRandomMixQueue(db);
        if (!tracks.length) {
          response = speakResponse('Your Muse library does not have any playable tracks yet.', { shouldEndSession: true });
          break;
        }
        trackSummary = `Library Shuffle (${tracks[0]!.title} — ${tracks[0]!.artist})`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks,
          contextLabel: 'your library on shuffle',
          shuffle: true,
          speech: `Shuffling your Muse library, starting with ${tracks[0]!.title} by ${tracks[0]!.artist}.`,
        });
        break;
      }

      case 'PlaySimilarIntent': {
        const seedQuery = getSlotValue(intent, 'Seed');
        let seedTrack: Extract<AlexaQueueItem, { kind: 'track' }> | null = null;
        if (seedQuery) {
          const songHit = await findSongQueue(db, seedQuery);
          if (songHit) seedTrack = songHit.matchedTrack;
          else {
            const artHit = await findArtistQueue(db, seedQuery, true);
            if (artHit?.tracks[0]?.kind === 'track') seedTrack = artHit.tracks[0];
          }
        } else {
          const session = await loadSession(db, deviceId);
          const cur = session?.queue[session.queueIndex];
          if (cur?.kind === 'track') seedTrack = cur;
        }
        if (!seedTrack) {
          response = speakResponse('Play a song first or tell me an artist or track to base the mix on.', { shouldEndSession: false });
          break;
        }
        const tracks = await findSimilarQueue(db, seedTrack);
        if (!tracks.length) {
          response = speakResponse('I could not find enough similar tracks in your library.', { shouldEndSession: true });
          break;
        }
        trackSummary = `Similar to ${seedTrack.title} — ${seedTrack.artist}`;
        response = await startQueuePlayback({
          cfg,
          baseUrl,
          deviceId,
          tracks,
          contextLabel: `music similar to ${seedTrack.title}`,
          shuffle: true,
          speech: `Playing music similar to ${seedTrack.title} by ${seedTrack.artist}.`,
        });
        break;
      }

      case 'PlayAnyIntent': {
        const query = getSlotValue(intent, 'Query');
        if (!query) {
          response = speakResponse('What would you like me to play?', { shouldEndSession: false });
          break;
        }
        // Smart waterfall: Decade -> Playlist -> Artist -> Album -> Song -> Genre -> Radio
        const dec = parseSpokenDecade(query);
        if (dec) {
          const tracks = await findDecadeQueue(db, dec.startYear, dec.endYear);
          if (tracks.length) {
            trackSummary = `${dec.label} mix`;
            response = await startQueuePlayback({ cfg, baseUrl, deviceId, tracks, contextLabel: `${dec.label} music`, shuffle: true, speech: `Playing music from the ${dec.label}.` });
            break;
          }
        }
        const [pl, art, alb, sng, gen, rad] = await Promise.all([
          findPlaylistQueue(db, query, linked.userId),
          findArtistQueue(db, query),
          findAlbumQueue(db, query),
          findSongQueue(db, query),
          findGenreQueue(db, query),
          findRadioStation(db, query, linked.ownerKey),
        ]);
        const candidates: Array<{ score: number; run: () => Promise<AlexaResponse>; summary: string }> = [];
        if (pl && pl.tracks.length) {
          candidates.push({
            score: scoreTextMatch(pl.title, query) + 4,
            summary: `Playlist: ${pl.title}`,
            run: () => startQueuePlayback({ cfg, baseUrl, deviceId, tracks: pl.tracks, contextLabel: `playlist ${pl.title}`, speech: `Playing your playlist ${pl.title}.` }),
          });
        }
        if (art && art.tracks.length) {
          candidates.push({
            score: scoreTextMatch(art.artistName, query) + 3,
            summary: `Artist: ${art.artistName}`,
            run: () => startQueuePlayback({ cfg, baseUrl, deviceId, tracks: art.tracks, contextLabel: `artist ${art.artistName}`, speech: `Playing ${art.artistName}.` }),
          });
        }
        if (alb && alb.tracks.length) {
          candidates.push({
            score: scoreTextMatch(alb.albumTitle, query) + 2,
            summary: `Album: ${alb.albumTitle} — ${alb.artistName}`,
            run: () => startQueuePlayback({ cfg, baseUrl, deviceId, tracks: alb.tracks, contextLabel: `album ${alb.albumTitle}`, speech: `Playing the album ${alb.albumTitle} by ${alb.artistName}.` }),
          });
        }
        if (sng) {
          candidates.push({
            score: scoreTextMatch(sng.matchedTrack.title, query) + 1,
            summary: `${sng.matchedTrack.title} — ${sng.matchedTrack.artist}`,
            run: () => startQueuePlayback({ cfg, baseUrl, deviceId, tracks: sng.tracks, contextLabel: sng.matchedTrack.title, speech: `Playing ${sng.matchedTrack.title} by ${sng.matchedTrack.artist}.` }),
          });
        }
        if (gen && gen.tracks.length) {
          candidates.push({
            score: 62,
            summary: `Genre: ${gen.genreLabel}`,
            run: () => startQueuePlayback({ cfg, baseUrl, deviceId, tracks: gen.tracks, contextLabel: `${gen.genreLabel} music`, shuffle: true, speech: `Playing ${gen.genreLabel} music from your library.` }),
          });
        }
        if (rad) {
          candidates.push({
            score: scoreTextMatch(rad.title, query),
            summary: `Radio: ${rad.title}`,
            run: () => startQueuePlayback({ cfg, baseUrl, deviceId, tracks: [rad], contextLabel: `radio ${rad.title}`, speech: `Tuning in to ${rad.title}.` }),
          });
        }
        candidates.sort((a, b) => b.score - a.score);
        if (candidates[0]) {
          trackSummary = candidates[0].summary;
          response = await candidates[0].run();
        } else {
          response = speakResponse(`I couldn't find ${query} in your Muse library.`, {
            shouldEndSession: false,
            reprompt: 'Try asking for a song, artist, album, playlist, or genre.',
          });
        }
        break;
      }

      case 'QueueAddIntent': {
        const song = getSlotValue(intent, 'Song');
        const artist = getSlotValue(intent, 'Artist');
        if (!song) {
          response = speakResponse('Which song would you like to add to the queue?', { shouldEndSession: false });
          break;
        }
        const found = await findSongQueue(db, song, artist || undefined);
        if (!found) {
          response = speakResponse(`I couldn't find ${song} in your library to add to the queue.`, { shouldEndSession: true });
          break;
        }
        const session = await loadSession(db, deviceId);
        if (!session || !session.queue.length || !session.isPlaying) {
          trackSummary = `${found.matchedTrack.title} — ${found.matchedTrack.artist}`;
          response = await startQueuePlayback({
            cfg,
            baseUrl,
            deviceId,
            tracks: found.tracks,
            contextLabel: found.matchedTrack.title,
            speech: `Playing ${found.matchedTrack.title} by ${found.matchedTrack.artist}.`,
          });
          break;
        }
        const insertIdx = Math.min(session.queue.length, session.queueIndex + 1);
        session.queue.splice(insertIdx, 0, found.matchedTrack);
        session.originalQueue.splice(Math.min(session.originalQueue.length, insertIdx), 0, found.matchedTrack);
        session.enqueuedToken = null;
        await saveSession(db, session);
        trackSummary = `Queued next: ${found.matchedTrack.title} — ${found.matchedTrack.artist}`;
        response = speakResponse(`Added ${found.matchedTrack.title} by ${found.matchedTrack.artist} up next.`, { shouldEndSession: true });
        break;
      }

      case 'WhatsPlayingIntent': {
        const session = await loadSession(db, deviceId);
        const cur = session?.queue[session.queueIndex];
        if (!cur) {
          response = speakResponse('Nothing is currently playing on Muse Music.', { shouldEndSession: true });
          break;
        }
        trackSummary = `${cur.title} — ${cur.artist}`;
        const parts = [`This is ${cur.title} by ${cur.artist}`];
        if (cur.album) parts.push(`from the album ${cur.album}`);
        if (cur.kind === 'track' && cur.year) parts.push(`released in ${cur.year}`);
        response = speakResponse(`${parts.join(', ')}.`, {
          shouldEndSession: true,
          cardTitle: `${cur.title} — ${cur.artist}`,
          cardContent: cur.album ? `${cur.artist} · ${cur.album}` : cur.artist,
          cardImage: cur.coverUrl,
        });
        break;
      }

      case 'LikeTrackIntent': {
        const session = await loadSession(db, deviceId);
        const cur = session?.queue[session.queueIndex];
        if (!cur || cur.kind !== 'track') {
          response = speakResponse('There is no library track playing right now to like.', { shouldEndSession: true });
          break;
        }
        const targetId = `file:${cur.fileId}`;
        await db.query(
          `insert into music_like (
             owner_key, user_id, kind, target_id, title, artist_name, album_title,
             cover_url, file_id, work_id, mbid, album_mbid, duration_ms
           ) values ($1, $2, 'track', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           on conflict (owner_key, kind, target_id) do update set
             title = excluded.title,
             artist_name = excluded.artist_name,
             album_title = excluded.album_title,
             created_at = now()`,
          [
            linked.ownerKey,
            linked.userId,
            targetId,
            cur.title,
            cur.artist,
            cur.album,
            cur.coverUrl,
            cur.fileId,
            cur.workId,
            cur.mbid,
            cur.albumMbid,
            cur.durationMs,
          ],
        );
        publish('activity', { kind: 'music-like', targetKind: 'track', targetId });
        trackSummary = `Liked: ${cur.title} — ${cur.artist}`;
        response = speakResponse(`Added ${cur.title} by ${cur.artist} to your liked songs.`, { shouldEndSession: true });
        break;
      }

      case 'UnlikeTrackIntent': {
        const session = await loadSession(db, deviceId);
        const cur = session?.queue[session.queueIndex];
        if (!cur || cur.kind !== 'track') {
          response = speakResponse('There is no library track playing right now.', { shouldEndSession: true });
          break;
        }
        const res = await db.query(
          `delete from music_like where owner_key = $1 and kind = 'track' and (file_id = $2::uuid or target_id = $3 or target_id = $4)`,
          [linked.ownerKey, cur.fileId, `file:${cur.fileId}`, cur.fileId],
        );
        trackSummary = `Unliked: ${cur.title} — ${cur.artist}`;
        response = speakResponse(
          res.rowCount ? `Removed ${cur.title} from your liked songs.` : `${cur.title} was not in your liked songs.`,
          { shouldEndSession: true },
        );
        break;
      }

      case 'AddToPlaylistIntent': {
        const playlistQuery = getSlotValue(intent, 'Playlist');
        const session = await loadSession(db, deviceId);
        const cur = session?.queue[session.queueIndex];
        if (!cur || cur.kind !== 'track') {
          response = speakResponse('There is no library track playing right now to add.', { shouldEndSession: true });
          break;
        }
        if (!playlistQuery) {
          response = speakResponse('Which playlist should I add this song to?', { shouldEndSession: false });
          break;
        }
        const playlists = await findEditablePlaylists(db, linked.userId, linked.isAdmin);
        let best: { pl: (typeof playlists)[number]; score: number } | null = null;
        for (const pl of playlists) {
          const score = scoreTextMatch(pl.title, playlistQuery);
          if (score >= 48 && (!best || score > best.score)) best = { pl, score };
        }
        if (!best) {
          response = speakResponse(`I couldn't find a playlist named ${playlistQuery}.`, { shouldEndSession: true });
          break;
        }
        const { rows: [posRow] } = await db.query<{ next_pos: number }>(
          `select coalesce(max(position), -1) + 1 as next_pos from music_playlist_track where playlist_id = $1`,
          [best.pl.id],
        );
        await db.query(
          `insert into music_playlist_track (
             playlist_id, position, work_id, file_id, mbid, album_mbid, title, artist_name, album_title, cover_url, duration_ms, added_by
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            best.pl.id,
            posRow?.next_pos ?? 0,
            cur.workId,
            cur.fileId,
            cur.mbid,
            cur.albumMbid,
            cur.title,
            cur.artist,
            cur.album,
            cur.coverUrl,
            cur.durationMs,
            linked.userId,
          ],
        );
        await db.query(`update music_playlist set updated_at = now() where id = $1`, [best.pl.id]);
        trackSummary = `Added ${cur.title} to ${best.pl.title}`;
        response = speakResponse(`Added ${cur.title} to your playlist ${best.pl.title}.`, { shouldEndSession: true });
        break;
      }

      case 'LibraryStatsIntent': {
        const streamable = streamableAudioSql('f');
        const [{ rows: [counts] }, { rows: [plCount] }, { rows: [likeCount] }] = await Promise.all([
          db.query<{ tracks: number; albums: number; artists: number }>(
            `select
               count(distinct f.id)::int as tracks,
               count(distinct case when w.kind = 'album' then w.id end)::int as albums,
               count(distinct lower(nullif(w.metadata->>'artistName', '')))::int as artists
             from file f
             join work w on w.id = f.work_id
             where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable}`,
          ),
          db.query<{ n: number }>(`select count(*)::int as n from music_playlist`),
          db.query<{ n: number }>(`select count(*)::int as n from music_like where owner_key = $1 and kind = 'track'`, [linked.ownerKey]),
        ]);
        const t = counts?.tracks ?? 0;
        const alb = counts?.albums ?? 0;
        const art = counts?.artists ?? 0;
        const pl = plCount?.n ?? 0;
        const lk = likeCount?.n ?? 0;
        response = speakResponse(
          `Your Muse library has ${t} ${t === 1 ? 'song' : 'songs'} across ${alb} ${alb === 1 ? 'album' : 'albums'} by ${art} ${art === 1 ? 'artist' : 'artists'}, with ${pl} ${pl === 1 ? 'playlist' : 'playlists'} and ${lk} liked ${lk === 1 ? 'song' : 'songs'}.`,
          { shouldEndSession: true, cardTitle: 'Muse Library Stats' },
        );
        break;
      }

      // --- Built-in Amazon Playback Control Intents ---
      case 'AMAZON.PauseIntent':
      case 'AMAZON.StopIntent':
      case 'AMAZON.CancelIntent': {
        const session = await loadSession(db, deviceId);
        if (session) {
          if (typeof audioCtx?.offsetInMilliseconds === 'number') session.offsetMs = audioCtx.offsetInMilliseconds;
          session.isPlaying = false;
          await saveSession(db, session);
          await updateListeningState(linked.userId, null, false);
        }
        response = directiveOnlyResponse([{ type: 'AudioPlayer.Stop' }]);
        break;
      }

      case 'AMAZON.ResumeIntent': {
        const session = await loadSession(db, deviceId);
        if (!session || !session.queue.length) {
          const tracks = await findRandomMixQueue(db);
          if (!tracks.length) {
            response = speakResponse('There is nothing paused to resume, and your library has no tracks yet.', { shouldEndSession: true });
            break;
          }
          response = await startQueuePlayback({
            cfg,
            baseUrl,
            deviceId,
            tracks,
            contextLabel: 'your library',
            shuffle: true,
            speech: `Starting a mix from your Muse library with ${tracks[0]!.title} by ${tracks[0]!.artist}.`,
          });
          break;
        }
        if (!baseUrl) {
          response = speakResponse('Muse Music needs a public HTTPS Remote Access URL to resume playback.');
          break;
        }
        const cur = session.queue[session.queueIndex] ?? session.queue[0]!;
        const token = makeStreamInstanceToken(session.queueIndex);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        trackSummary = `Resumed: ${cur.title} — ${cur.artist}`;
        response = directiveOnlyResponse([
          buildAudioPlayerPlayDirective({
            playBehavior: 'REPLACE_ALL',
            url: buildStreamUrl(baseUrl, cur, cfg),
            token,
            offsetInMilliseconds: cur.kind === 'radio' ? 0 : session.offsetMs,
            item: cur,
          }),
        ]);
        break;
      }

      case 'AMAZON.NextIntent': {
        const session = await loadSession(db, deviceId);
        if (!session || !session.queue.length) {
          response = speakResponse('There is no active queue right now.', { shouldEndSession: true });
          break;
        }
        const nextIdx = nextTrackIndex(session);
        if (nextIdx === null) {
          session.isPlaying = false;
          await saveSession(db, session);
          response = speakResponse('You have reached the end of the queue.', { directives: [{ type: 'AudioPlayer.Stop' }] });
          break;
        }
        if (!baseUrl) {
          response = speakResponse('Muse Music needs a public HTTPS Remote Access URL to stream audio.');
          break;
        }
        session.queueIndex = nextIdx;
        session.offsetMs = 0;
        const item = session.queue[nextIdx]!;
        const token = makeStreamInstanceToken(nextIdx);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        trackSummary = `${item.title} — ${item.artist}`;
        response = directiveOnlyResponse([
          buildAudioPlayerPlayDirective({
            playBehavior: 'REPLACE_ALL',
            url: buildStreamUrl(baseUrl, item, cfg),
            token,
            offsetInMilliseconds: 0,
            item,
          }),
        ]);
        break;
      }

      case 'AMAZON.PreviousIntent': {
        const session = await loadSession(db, deviceId);
        if (!session || !session.queue.length || !baseUrl) {
          response = speakResponse('There is no previous track to play.', { shouldEndSession: true });
          break;
        }
        const elapsed = audioCtx?.offsetInMilliseconds ?? session.offsetMs;
        const prevIdx = elapsed > 10_000 ? session.queueIndex : Math.max(0, session.queueIndex - 1);
        session.queueIndex = prevIdx;
        session.offsetMs = 0;
        const item = session.queue[prevIdx]!;
        const token = makeStreamInstanceToken(prevIdx);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        trackSummary = `${item.title} — ${item.artist}`;
        response = directiveOnlyResponse([
          buildAudioPlayerPlayDirective({
            playBehavior: 'REPLACE_ALL',
            url: buildStreamUrl(baseUrl, item, cfg),
            token,
            offsetInMilliseconds: 0,
            item,
          }),
        ]);
        break;
      }

      case 'AMAZON.StartOverIntent': {
        const session = await loadSession(db, deviceId);
        const cur = session?.queue[session.queueIndex];
        if (!session || !cur || !baseUrl) {
          response = speakResponse('Nothing is currently playing to restart.', { shouldEndSession: true });
          break;
        }
        session.offsetMs = 0;
        const token = makeStreamInstanceToken(session.queueIndex);
        session.currentToken = token;
        session.enqueuedToken = null;
        session.isPlaying = true;
        await saveSession(db, session);
        trackSummary = `Restarted: ${cur.title}`;
        response = directiveOnlyResponse([
          buildAudioPlayerPlayDirective({
            playBehavior: 'REPLACE_ALL',
            url: buildStreamUrl(baseUrl, cur, cfg),
            token,
            offsetInMilliseconds: 0,
            item: cur,
          }),
        ]);
        break;
      }

      case 'AMAZON.ShuffleOnIntent': {
        const session = await loadSession(db, deviceId);
        if (!session || !session.queue.length) {
          response = speakResponse('Shuffle will apply once you start playing music.', { shouldEndSession: true });
          break;
        }
        if (!session.shuffle) {
          session.originalQueue = [...session.queue];
          session.queue = shuffleKeepingFirst(session.queue, session.queueIndex);
          session.queueIndex = 0;
          session.shuffle = true;
          session.enqueuedToken = null;
          await saveSession(db, session);
        }
        response = speakResponse('Shuffle is on.', { shouldEndSession: true });
        break;
      }

      case 'AMAZON.ShuffleOffIntent': {
        const session = await loadSession(db, deviceId);
        if (session && session.shuffle) {
          const cur = session.queue[session.queueIndex];
          const restored = session.originalQueue.length ? [...session.originalQueue] : [...session.queue];
          const restoredIdx = cur
            ? Math.max(0, restored.findIndex((x) => (x.kind === 'track' && cur.kind === 'track' ? x.fileId === cur.fileId : x.title === cur.title)))
            : 0;
          session.queue = restored;
          session.queueIndex = restoredIdx;
          session.shuffle = false;
          session.enqueuedToken = null;
          await saveSession(db, session);
        }
        response = speakResponse('Shuffle is off.', { shouldEndSession: true });
        break;
      }

      case 'AMAZON.LoopOnIntent': {
        const session = await loadSession(db, deviceId);
        if (session) {
          session.loopMode = 'all';
          session.enqueuedToken = null;
          await saveSession(db, session);
        }
        response = speakResponse('Loop mode is on.', { shouldEndSession: true });
        break;
      }

      case 'AMAZON.LoopOffIntent': {
        const session = await loadSession(db, deviceId);
        if (session) {
          session.loopMode = 'off';
          session.enqueuedToken = null;
          await saveSession(db, session);
        }
        response = speakResponse('Loop mode is off.', { shouldEndSession: true });
        break;
      }

      case 'AMAZON.RepeatIntent': {
        const session = await loadSession(db, deviceId);
        if (session) {
          session.loopMode = session.loopMode === 'one' ? 'off' : 'one';
          session.enqueuedToken = null;
          await saveSession(db, session);
          response = speakResponse(
            session.loopMode === 'one' ? 'Repeating the current track.' : 'Track repeat is off.',
            { shouldEndSession: true },
          );
        } else {
          response = speakResponse('Nothing is currently playing to repeat.', { shouldEndSession: true });
        }
        break;
      }

      case 'AMAZON.HelpIntent': {
        response = speakResponse(
          'You can ask Muse Music to play a song, artist, album, playlist, genre, decade, your liked songs, recently added music, top songs, or saved radio stations. While listening, you can say next, previous, shuffle on, loop on, what is playing, like this song, add a song to the queue, or play something like this. What would you like to hear?',
          {
            shouldEndSession: false,
            reprompt: 'Try saying, play my liked songs, or shuffle my library.',
            cardTitle: 'Muse Music Help',
          },
        );
        break;
      }

      default: {
        response = speakResponse(
          'I am not sure how to do that yet. Try asking me to play a song, artist, album, playlist, genre, or your liked songs.',
          { shouldEndSession: false, reprompt: 'What would you like to listen to?' },
        );
        break;
      }
    }

    await recordAlexaActivity(db, {
      deviceId,
      requestType: reqType,
      intentName: name,
      slots: flatSlots,
      speech: response.response.outputSpeech?.text ?? null,
      trackSummary,
      ok: true,
    });

    return { response, matchedIntent: name, trackSummary };
  }

  return { handleAlexaEnvelope, resolvePublicHttpsOrigin, allowLoopbackSpeakers: Boolean(opts.allowLoopbackSpeakers) };
}

// ---------- 8. Fastify Route Registration ----------

export function musicAlexaRoutes(
  app: FastifyInstance,
  {
    db,
    allowLoopbackSpeakers = false,
    fetchCert,
  }: {
    db: pg.Pool;
    allowLoopbackSpeakers?: boolean;
    fetchCert?: (url: string) => Promise<string>;
  },
) {
  const { handleAlexaEnvelope, resolvePublicHttpsOrigin } = createAlexaHandlers(db, { allowLoopbackSpeakers });
  const webhookRateLimiter = createRateLimiter({ maxAttempts: 120, windowMs: 60_000 });

  /** Admin: read Alexa Skill config, resolved HTTPS webhook URL, library readiness & users. */
  app.get('/api/music/alexa/config', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can view Alexa skill settings' });
    }
    const [cfg, remoteMeta, savedPublic, usersRes, sessionsRes, statsRes] = await Promise.all([
      loadOrInitConfig(db),
      getSetting<Partial<StoredRemoteAccessMeta>>(db, 'music.remote.config'),
      getSetting<string>(db, 'publicUrl'),
      db.query<{ id: string; username: string; roles: string[] }>(`select id, username, roles from app_user order by created_at asc`),
      db.query<{
        device_id: string;
        queue_index: number;
        queue_len: number;
        current_title: string | null;
        current_artist: string | null;
        context_label: string | null;
        is_playing: boolean;
        shuffle: boolean;
        loop_mode: AlexaLoopMode;
        updated_at: string;
      }>(
        `select
           device_id,
           queue_index,
           jsonb_array_length(queue)::int as queue_len,
           queue->queue_index->>'title' as current_title,
           queue->queue_index->>'artist' as current_artist,
           context_label,
           is_playing,
           shuffle,
           loop_mode,
           updated_at
         from music_alexa_session
         order by updated_at desc
         limit 12`,
      ),
      db.query<{ tracks: number; playlists: number; stations: number }>(
        `select
           (select count(*)::int from file f join work w on w.id = f.work_id where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active' and ${streamableAudioSql('f')}) as tracks,
           (select count(*)::int from music_playlist) as playlists,
           (select count(*)::int from music_radio_station) as stations`,
      ),
    ]);

    const remotePublicUrl = resolveEffectivePublicUrl(remoteMeta, savedPublic);
    const remoteReady = remotePublicUrl.startsWith('https://');
    const webhookPath = `/api/music/alexa/webhook/${cfg.webhookToken}`;
    const webhookUrl = remoteReady ? `${remotePublicUrl}${webhookPath}` : '';

    return {
      config: {
        enabled: cfg.enabled,
        invocationName: cfg.invocationName,
        skillId: cfg.skillId,
        verifySignatures: cfg.verifySignatures,
        linkedUserId: cfg.linkedUserId,
        audioFormat: cfg.audioFormat,
        bitrateKbps: cfg.bitrateKbps,
        scrobblePlays: cfg.scrobblePlays,
        webhookToken: cfg.webhookToken,
        updatedAt: cfg.updatedAt,
      },
      remotePublicUrl,
      remoteMode: remoteMeta?.mode ?? (remotePublicUrl ? 'custom' : 'none'),
      remoteReady,
      webhookPath,
      webhookUrl,
      users: usersRes.rows,
      library: statsRes.rows[0] ?? { tracks: 0, playlists: 0, stations: 0 },
      sessions: sessionsRes.rows.map((s) => ({
        deviceId: s.device_id,
        shortDeviceId: s.device_id.length > 16 ? `…${s.device_id.slice(-10)}` : s.device_id,
        queueIndex: s.queue_index,
        queueLength: s.queue_len,
        currentTitle: s.current_title,
        currentArtist: s.current_artist,
        contextLabel: s.context_label,
        isPlaying: s.is_playing,
        shuffle: s.shuffle,
        loopMode: s.loop_mode,
        updatedAt: s.updated_at,
      })),
    };
  });

  /** Admin: update Alexa Skill config. */
  app.put<{
    Body: {
      enabled?: boolean;
      invocationName?: string;
      skillId?: string;
      verifySignatures?: boolean;
      linkedUserId?: string | null;
      audioFormat?: AlexaAudioFormat;
      bitrateKbps?: AlexaBitrateKbps;
      scrobblePlays?: boolean;
    };
  }>(
    '/api/music/alexa/config',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            invocationName: { type: 'string', minLength: 2, maxLength: 60 },
            skillId: { type: 'string', maxLength: 120 },
            verifySignatures: { type: 'boolean' },
            linkedUserId: { type: ['string', 'null'], maxLength: 64 },
            audioFormat: { enum: ['mp3', 'aac'] },
            bitrateKbps: { enum: [128, 192, 256, 320] },
            scrobblePlays: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) {
        return reply.code(403).send({ error: 'Only admins can update Alexa skill settings' });
      }
      const prev = await loadOrInitConfig(db);
      const b = req.body;
      let linkedUserId = prev.linkedUserId;
      if (b.linkedUserId !== undefined) {
        if (b.linkedUserId === null || b.linkedUserId === '') {
          linkedUserId = null;
        } else if (!UUID_RE.test(b.linkedUserId)) {
          return reply.code(400).send({ error: 'linkedUserId must be a valid user UUID or null' });
        } else {
          linkedUserId = b.linkedUserId;
        }
      }
      const nextSkillId = b.skillId !== undefined ? b.skillId.trim() : prev.skillId;
      if (nextSkillId && !/^amzn1\.ask\.skill\.[a-zA-Z0-9._-]+$/.test(nextSkillId)) {
        return reply.code(400).send({ error: 'Skill ID must look like amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' });
      }
      const next: StoredAlexaConfig = {
        ...prev,
        enabled: b.enabled ?? prev.enabled,
        invocationName: b.invocationName !== undefined ? (b.invocationName.trim().toLowerCase() || 'muse music') : prev.invocationName,
        skillId: nextSkillId,
        verifySignatures: b.verifySignatures ?? prev.verifySignatures,
        linkedUserId,
        audioFormat: b.audioFormat ?? prev.audioFormat,
        bitrateKbps: b.bitrateKbps ?? prev.bitrateKbps,
        scrobblePlays: b.scrobblePlays ?? prev.scrobblePlays,
        updatedAt: new Date().toISOString(),
      };
      await setSetting(db, SETTINGS_KEY, sealFields(next));
      return {
        ok: true,
        config: {
          enabled: next.enabled,
          invocationName: next.invocationName,
          skillId: next.skillId,
          verifySignatures: next.verifySignatures,
          linkedUserId: next.linkedUserId,
          audioFormat: next.audioFormat,
          bitrateKbps: next.bitrateKbps,
          scrobblePlays: next.scrobblePlays,
          webhookToken: next.webhookToken,
          updatedAt: next.updatedAt,
        },
      };
    },
  );

  /** Admin: rotate webhook secret token and stream signing key. */
  app.post('/api/music/alexa/rotate-token', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can rotate Alexa credentials' });
    }
    const prev = await loadOrInitConfig(db);
    const next: StoredAlexaConfig = {
      ...prev,
      webhookToken: randomBytes(24).toString('hex'),
      streamSecret: randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };
    await setSetting(db, SETTINGS_KEY, sealFields(next));
    const remoteOrigin = await resolvePublicHttpsOrigin();
    return {
      ok: true,
      webhookToken: next.webhookToken,
      webhookPath: `/api/music/alexa/webhook/${next.webhookToken}`,
      webhookUrl: remoteOrigin ? `${remoteOrigin}/api/music/alexa/webhook/${next.webhookToken}` : '',
    };
  });

  /** Admin: generate & download the library-seeded Alexa Interaction Model JSON. */
  app.get<{ Querystring: { download?: '0' | '1' } }>('/api/music/alexa/model', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { download: { enum: ['0', '1'] } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can export the Alexa interaction model' });
    }
    const cfg = await loadOrInitConfig(db);
    const streamable = streamableAudioSql('f');
    const [artistsRes, albumsRes, songsRes, playlistsRes, genresRes, stationsRes] = await Promise.all([
      db.query<{ v: string }>(
        `select distinct w.metadata->>'artistName' as v
           from work w join file f on f.work_id = w.id
          where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable}
            and nullif(w.metadata->>'artistName', '') is not null
          limit 80`,
      ),
      db.query<{ v: string }>(
        `select distinct w.title as v
           from work w join file f on f.work_id = w.id
          where w.kind = 'album' and w.added_at is not null and w.status = 'active' and ${streamable}
          limit 80`,
      ),
      db.query<{ v: string }>(
        `select distinct coalesce(u.title, w.title) as v
           from file f join work w on w.id = f.work_id left join unit u on u.id = f.unit_ids[1]
          where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable}
          limit 60`,
      ),
      db.query<{ v: string }>(`select title as v from music_playlist order by pinned desc, updated_at desc limit 80`),
      db.query<{ v: string }>(
        `select distinct g as v
           from work w, unnest(coalesce(w.genres, '{}'::text[])) g
          where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
          limit 60`,
      ),
      db.query<{ v: string }>(`select name as v from music_radio_station order by created_at desc limit 60`),
    ]);

    const model = buildAlexaInteractionModel({
      invocationName: cfg.invocationName,
      artists: artistsRes.rows.map((r) => r.v),
      albums: albumsRes.rows.map((r) => r.v),
      songs: songsRes.rows.map((r) => r.v),
      playlists: playlistsRes.rows.map((r) => r.v),
      genres: genresRes.rows.map((r) => r.v),
      stations: stationsRes.rows.map((r) => r.v),
    });

    if (req.query.download === '1') {
      reply.header('content-disposition', 'attachment; filename="muse-alexa-interaction-model.json"');
      reply.header('content-type', 'application/json; charset=utf-8');
      return reply.send(JSON.stringify(model, null, 2));
    }
    return model;
  });

  /** Admin: recent voice requests & playback activity log. */
  app.get('/api/music/alexa/activity', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can view Alexa activity' });
    }
    const { rows } = await db.query<{
      id: string;
      device_id: string;
      request_type: string;
      intent_name: string | null;
      slots: Record<string, string>;
      speech: string | null;
      track_summary: string | null;
      ok: boolean;
      error: string | null;
      created_at: string;
    }>(
      `select id, device_id, request_type, intent_name, slots, speech, track_summary, ok, error, created_at
         from music_alexa_activity
        order by created_at desc
        limit 40`,
    );
    return {
      activity: rows.map((r) => ({
        id: r.id,
        deviceId: r.device_id.length > 16 ? `…${r.device_id.slice(-10)}` : r.device_id,
        requestType: r.request_type,
        intentName: r.intent_name,
        slots: r.slots ?? {},
        speech: r.speech,
        trackSummary: r.track_summary,
        ok: r.ok,
        error: r.error,
        createdAt: r.created_at,
      })),
    };
  });

  /** Admin: built-in Voice Simulator to test phrases against the real library & queue engine. */
  app.post<{ Body: { utterance: string; deviceId?: string } }>(
    '/api/music/alexa/test-utterance',
    {
      schema: {
        body: {
          type: 'object',
          required: ['utterance'],
          additionalProperties: false,
          properties: {
            utterance: { type: 'string', minLength: 1, maxLength: 240 },
            deviceId: { type: 'string', maxLength: 80 },
          },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) {
        return reply.code(403).send({ error: 'Only admins can run Alexa voice simulations' });
      }
      const cfg = await loadOrInitConfig(db);
      const parsed = parseVoiceSimulatorUtterance(req.body.utterance);
      const deviceId = req.body.deviceId?.trim() || 'simulator';
      const envelope: AlexaRequestEnvelope = parsed.intentName === '__LAUNCH__'
        ? {
          version: '1.0',
          context: { System: { device: { deviceId } } },
          request: { type: 'LaunchRequest', timestamp: new Date().toISOString() },
        }
        : {
          version: '1.0',
          context: { System: { device: { deviceId } } },
          request: {
            type: 'IntentRequest',
            timestamp: new Date().toISOString(),
            intent: { name: parsed.intentName, slots: parsed.slots },
          },
        };
      const remoteOrigin = await resolvePublicHttpsOrigin(req);
      const result = await handleAlexaEnvelope(envelope, cfg, req, {
        // If no public HTTPS URL is configured yet, still simulate with a placeholder so the admin can inspect matching!
        forceBaseUrl: remoteOrigin || 'https://configure-remote-access.example',
      });
      const playDirective = result.response.response.directives?.find((d) => d.type === 'AudioPlayer.Play') as
        | { audioItem?: { stream?: { url?: string }; metadata?: { title?: string; subtitle?: string } } }
        | undefined;
      return {
        utterance: req.body.utterance,
        parsedIntent: parsed.intentName === '__LAUNCH__' ? 'LaunchRequest' : parsed.intentName,
        slots: Object.fromEntries(Object.entries(parsed.slots).map(([k, v]) => [k, v.value ?? ''])),
        speech: result.response.response.outputSpeech?.text ?? null,
        trackSummary: result.trackSummary,
        streamReady: Boolean(remoteOrigin),
        streamUrlPreview: playDirective?.audioItem?.stream?.url ?? null,
        metadata: playDirective?.audioItem?.metadata ?? null,
        rawResponse: result.response,
      };
    },
  );

  /**
   * Public Alexa Skills Kit HTTPS Webhook Endpoint.
   * Scoped inside `app.register` so raw-body JSON parsing is isolated strictly to this route for RSA signature verification.
   */
  app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 512 * 1024 }, (req, body, done) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      (req as RawBodyRequest).rawBody = buf;
      try {
        done(null, JSON.parse(buf.toString('utf8')));
      } catch (err) {
        done(err as Error);
      }
    });

    scoped.post<{ Params: { webhookToken: string }; Body: AlexaRequestEnvelope }>(
      '/api/music/alexa/webhook/:webhookToken',
      async (req, reply) => {
        const ip = clientIpForRateLimit(req);
        const rate = webhookRateLimiter.check(ip);
        if (!rate.allowed) {
          reply.header('retry-after', String(rate.retryAfterSec));
          return reply.code(429).send({ error: 'Too many requests' });
        }

        const cfg = await loadOrInitConfig(db);
        if (!cfg.enabled) {
          return reply.code(403).send({ error: 'Alexa skill is disabled in Muse settings' });
        }
        if (!safeEqualString(req.params.webhookToken, cfg.webhookToken)) {
          return reply.code(403).send({ error: 'Invalid Alexa webhook token' });
        }

        const envelope = req.body;
        if (!envelope || typeof envelope !== 'object' || !envelope.request?.type) {
          return reply.code(400).send({ error: 'Invalid Alexa request envelope' });
        }

        // Optional Skill ID allowlist check
        if (cfg.skillId) {
          const reqAppId = envelope.context?.System?.application?.applicationId
            ?? envelope.session?.application?.applicationId
            ?? '';
          if (!reqAppId || !safeEqualString(reqAppId, cfg.skillId)) {
            await recordAlexaActivity(db, {
              deviceId: envelope.context?.System?.device?.deviceId || 'unknown',
              requestType: envelope.request.type,
              ok: false,
              error: 'Skill applicationId mismatch',
            });
            return reply.code(403).send({ error: 'Alexa Skill ID mismatch' });
          }
        }

        // Amazon Alexa cryptographic signature + certificate chain + ±150s timestamp verification
        if (cfg.verifySignatures) {
          const rawBody = (req as RawBodyRequest).rawBody ?? Buffer.from(JSON.stringify(envelope), 'utf8');
          const sigRes = await verifyAlexaRequestSignature({
            headers: req.headers,
            rawBody,
            timestamp: envelope.request.timestamp,
            fetchCert,
          });
          if (!sigRes.ok) {
            await recordAlexaActivity(db, {
              deviceId: envelope.context?.System?.device?.deviceId || 'unknown',
              requestType: envelope.request.type,
              ok: false,
              error: `Signature check failed: ${sigRes.reason}`,
            });
            return reply.code(400).send({ error: `Alexa signature verification failed: ${sigRes.reason}` });
          }
        }

        const { response } = await handleAlexaEnvelope(envelope, cfg, req);
        return reply.code(200).header('content-type', 'application/json; charset=utf-8').send(response);
      },
    );
  });

  /** Public HMAC-signed Audio Stream endpoint fetched directly by Amazon Echo devices (GET & HEAD). */
  const handleAlexaStream = async (req: FastifyRequest<{ Params: { signedToken: string } }>, reply: FastifyReply) => {
    const cfg = await loadOrInitConfig(db);
    if (!cfg.enabled) return reply.code(403).send({ error: 'Alexa skill is disabled' });

    const payload = verifyAlexaStreamToken(req.params.signedToken, cfg.streamSecret);
    if (!payload) return reply.code(403).send({ error: 'Invalid or expired Alexa stream token' });

    if (payload.k === 'r') {
      const { rows: [st] } = await db.query<{ stream_url: string }>(
        `select stream_url from music_radio_station where id = $1`,
        [payload.id],
      );
      if (!st?.stream_url) return reply.code(404).send({ error: 'Radio station not found' });
      if (req.method === 'HEAD') {
        reply.header('content-type', 'audio/mpeg');
        reply.header('cache-control', 'no-store');
        return reply.code(200).send();
      }
      return relayRemoteAudioStream(req, reply, st.stream_url, {
        allowLoopback: allowLoopbackSpeakers,
        streamMode: 'alexa-radio',
      });
    }

    const { rows: [fRow] } = await db.query<{ id: string; path: string }>(
      `select f.id, f.path
         from file f
         join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'`,
      [payload.id],
    );
    if (!fRow) return reply.code(404).send({ error: 'Audio track not found' });

    const ext = extname(fRow.path).toLowerCase();
    // Echo devices reliably play MP3 and M4A/AAC; transcode FLAC/OGG/Opus/WAV/ALAC automatically via FFmpeg disk cache.
    const alreadyCompatible = (payload.fmt === 'mp3' && ext === '.mp3')
      || (payload.fmt === 'aac' && (ext === '.m4a' || ext === '.aac'));

    if (req.method === 'HEAD') {
      reply.header('content-type', payload.fmt === 'aac' ? 'audio/mp4' : 'audio/mpeg');
      reply.header('accept-ranges', 'bytes');
      reply.header('cache-control', 'private, max-age=3600');
      return reply.code(200).send();
    }

    const format: TranscodeFormat | undefined = alreadyCompatible ? undefined : payload.fmt;
    return streamAudioWithProfile(req, reply, fRow, {
      format,
      bitrate: format ? payload.br : undefined,
      cacheControl: 'private, max-age=3600',
    });
  };

  // Fastify auto-exposes HEAD for GET routes; handleAlexaStream short-circuits HEAD cleanly without streaming a body.
  app.get<{ Params: { signedToken: string } }>('/api/music/alexa/stream/:signedToken', handleAlexaStream);
}
