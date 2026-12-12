// Milestone 5 — "Own Your Algorithm":
// Infinite Autoplay & Entity Radio, Guest DJs (Stretch, Deep Cuts, Time Machine, Twofer, Contiguous),
// Smart Shuffle with ListenBrainz/Aggregator Discovery Injections + 1-click Acquire metadata,
// 2-Tier Sonic Intelligence (built-in acoustic vectors + optional CLAP/AudioMuse-AI sidecar),
// Sonic Adventures (Track A → Track B acoustic pathfinder), Natural-Language Vibe Search,
// Expanded Personalized Mixes (Daily Mixes 1-6, On Repeat, Repeat Rewind, Time Capsule, Lossless Showcase),
// and Interactive Muse Wrapped + Shareable SVG Card.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Aggregator } from '@muse/cache';
import { assertSafeSpeakerUrl, safeSpeakerFetch } from '@muse/players';
import { can, type User } from './auth.ts';
import { getSetting, setSetting } from './jobs.ts';
import { streamableAudioSql } from './music.ts';
import { visibleTo } from './plays.ts';

type Fetch = typeof fetch;

export type GuestDjMode = 'stretch' | 'deep_cuts' | 'time_machine' | 'twofer' | 'contiguous';

export type IntelligenceTrack = {
  key: string;
  fileId: string;
  workId: string;
  unitId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  artistMbid: string | null;
  title: string;
  artist: string;
  album: string | null;
  year: number | null;
  discNumber: number | null;
  trackNumber: number | null;
  coverUrl: string | null;
  durationMs: number | null;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  lossless: boolean;
  hiRes: boolean;
  genres: string[];
  plays: number;
  lastPlayedAt: string | null;
  liked: boolean;
  trackLufs: number | null;
  bpm: number | null;
  energy: number | null;
  danceability: number | null;
  valence: number | null;
  sonicEmbedding: number[] | null;
  streamUrl: string;
  isDiscoveryInjection?: boolean;
  previewUrl?: string | null;
  reason?: string;
};

export type DiscoveryCandidate = {
  title: string;
  artist: string;
  album?: string | null;
  mbid?: string | null;
  artistMbid?: string | null;
  coverUrl?: string | null;
  previewUrl?: string | null;
  reason?: string;
};

const LOSSLESS_SQL = `(lower(f.path) like '%.flac' or lower(f.path) like '%.alac' or lower(f.path) like '%.wav' or lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) in ('flac', 'flac-24bit', 'alac', 'wav') or coalesce((f.facts->>'lossless')::boolean, false))`;
const BIT_DEPTH_SQL = `coalesce(case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int end, case when (f.facts->>'bitDepth') ~ '^\\d+$' then (f.facts->>'bitDepth')::int end)`;
const SAMPLE_RATE_SQL = `case when (f.facts->'mediaInfo'->>'audioSampleRateKhz') ~ '^\\d+(\\.\\d+)?$' then (f.facts->'mediaInfo'->>'audioSampleRateKhz')::float8 end`;
const BITRATE_SQL = `case when (f.facts->'mediaInfo'->>'bitrateKbps') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'bitrateKbps')::int end`;
const HIRES_SQL = `(${LOSSLESS_SQL} and (coalesce(${BIT_DEPTH_SQL}, 0) >= 24 or coalesce(${SAMPLE_RATE_SQL}, 0) > 48))`;

const ownerKeyOf = (user: User | undefined) => user?.id ?? 'local';
const isAdminUser = (user: User | undefined) => !user || can(user, 'admin');

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** Derives deterministic energy/danceability/valence proxies from loudness/BPM/genres when not supplied by a Sonic AI sidecar. */
export function deriveAcousticFeatures(t: {
  trackLufs?: number | null;
  bpm?: number | null;
  energy?: number | null;
  danceability?: number | null;
  valence?: number | null;
  genres?: string[];
}): { energy: number; danceability: number; valence: number } {
  const gText = (t.genres ?? []).join(' ').toLowerCase();
  const lufsNorm = t.trackLufs !== null && t.trackLufs !== undefined && Number.isFinite(t.trackLufs)
    ? clamp01((t.trackLufs + 24) / 18) // -24 LUFS (quiet) .. -6 LUFS (loud)
    : 0.55;
  const bpmNorm = t.bpm !== null && t.bpm !== undefined && Number.isFinite(t.bpm)
    ? clamp01((t.bpm - 60) / 120) // 60..180 BPM
    : 0.5;

  let energy = t.energy ?? clamp01(lufsNorm * 0.65 + bpmNorm * 0.35);
  let danceability = t.danceability ?? clamp01(bpmNorm * 0.6 + (/(dance|electronic|house|disco|funk|hip-?hop|pop|synth)/i.test(gText) ? 0.3 : 0.15));
  let valence = t.valence ?? 0.52;

  if (t.energy === null || t.energy === undefined) {
    if (/(metal|punk|hardcore|drum|techno|rock|hyperpop)/i.test(gText)) energy = clamp01(energy + 0.18);
    if (/(ambient|classical|sleep|acoustic|folk|piano|lullaby)/i.test(gText)) energy = clamp01(energy - 0.22);
  }
  if (t.valence === null || t.valence === undefined) {
    if (/(pop|funk|disco|reggae|ska|surf|happy|tropical)/i.test(gText)) valence = clamp01(valence + 0.22);
    if (/(doom|goth|dark|sad|emo|melanchol|shoegaze|post-punk|noir|blues)/i.test(gText)) valence = clamp01(valence - 0.22);
  }

  return {
    energy: Number(energy.toFixed(3)),
    danceability: Number(danceability.toFixed(3)),
    valence: Number(valence.toFixed(3)),
  };
}

/** Normalized 6-dim built-in acoustic feature vector: [lufsNorm, energy, bpmNorm, valence, danceability, eraNorm]. */
export function computeAcousticVector(t: Pick<IntelligenceTrack, 'trackLufs' | 'bpm' | 'energy' | 'danceability' | 'valence' | 'year' | 'genres'>): number[] {
  const feats = deriveAcousticFeatures(t);
  const lufsNorm = t.trackLufs !== null && Number.isFinite(t.trackLufs) ? clamp01((t.trackLufs + 24) / 18) : feats.energy;
  const bpmNorm = t.bpm !== null && Number.isFinite(t.bpm) ? clamp01((t.bpm - 60) / 120) : 0.5;
  const eraNorm = t.year && t.year >= 1950 ? clamp01((t.year - 1950) / 80) : 0.65;
  return [lufsNorm, feats.energy, bpmNorm, feats.valence, feats.danceability, eraNorm];
}

/** Distance in [0, 1] between two tracks using CLAP/Sonic embeddings when both have them, else acoustic + genre overlap. */
export function acousticDistance(a: IntelligenceTrack, b: IntelligenceTrack): number {
  if (a.sonicEmbedding && b.sonicEmbedding && a.sonicEmbedding.length > 0 && a.sonicEmbedding.length === b.sonicEmbedding.length) {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.sonicEmbedding.length; i++) {
      const av = a.sonicEmbedding[i]!;
      const bv = b.sonicEmbedding[i]!;
      dot += av * bv;
      na += av * av;
      nb += bv * bv;
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    if (denom > 0) return clamp01((1 - dot / denom) / 2);
  }

  const va = computeAcousticVector(a);
  const vb = computeAcousticVector(b);
  let sumSq = 0;
  for (let i = 0; i < va.length; i++) {
    const d = (va[i] ?? 0) - (vb[i] ?? 0);
    sumSq += d * d;
  }
  const euclid = clamp01(Math.sqrt(sumSq / va.length));

  const ga = new Set(a.genres.map((g) => g.toLowerCase()));
  const gb = new Set(b.genres.map((g) => g.toLowerCase()));
  let genreBonus = 0;
  if (ga.size > 0 && gb.size > 0) {
    let overlap = 0;
    for (const g of ga) if (gb.has(g)) overlap++;
    const jaccard = overlap / (ga.size + gb.size - overlap);
    genreBonus = jaccard * 0.28;
  }
  return clamp01(euclid - genreBonus);
}

/**
 * Computes a smooth Sonic Adventure path from `startFileId` to `endFileId` across the library.
 * Selects intermediate tracks whose acoustic vectors interpolate cleanly along the line from A → B.
 */
export function computeSonicAdventurePath(
  library: IntelligenceTrack[],
  startFileId: string,
  endFileId: string,
  totalTracks = 8,
): IntelligenceTrack[] {
  const byId = new Map(library.map((t) => [t.fileId, t]));
  const start = byId.get(startFileId);
  const end = byId.get(endFileId);
  if (!start || !end) return [];
  if (start.fileId === end.fileId) return [start];

  const count = Math.max(2, Math.min(20, Math.round(totalTracks)));
  const middleCount = count - 2;
  if (middleCount <= 0) return [start, end];

  const va = computeAcousticVector(start);
  const vb = computeAcousticVector(end);
  const used = new Set<string>([start.fileId, end.fileId]);
  const path: IntelligenceTrack[] = [{ ...start, reason: 'Adventure Start' }];
  let prev = start;

  for (let step = 1; step <= middleCount; step++) {
    const frac = step / (middleCount + 1);
    const targetVec = va.map((x, idx) => x + ((vb[idx] ?? x) - x) * frac);

    let best: IntelligenceTrack | null = null;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const cand of library) {
      if (used.has(cand.fileId)) continue;
      const vc = computeAcousticVector(cand);
      let targetDistSq = 0;
      for (let i = 0; i < targetVec.length; i++) {
        const d = (vc[i] ?? 0) - (targetVec[i] ?? 0);
        targetDistSq += d * d;
      }
      const targetDist = Math.sqrt(targetDistSq / targetVec.length);
      const stepSmoothness = acousticDistance(prev, cand);
      const artistPenalty = cand.artist.toLowerCase() === prev.artist.toLowerCase() ? 0.12 : 0;
      const cost = targetDist * 0.6 + stepSmoothness * 0.4 + artistPenalty;
      if (cost < bestCost) {
        bestCost = cost;
        best = cand;
      }
    }
    if (!best) break;
    used.add(best.fileId);
    path.push({ ...best, reason: `Step ${step}/${middleCount} · ${Math.round((1 - Math.min(1, bestCost)) * 100)}% sonic bridge` });
    prev = best;
  }

  path.push({ ...end, reason: 'Adventure Destination' });
  return path;
}

const VIBE_PROFILES: Record<string, { energy?: number; valence?: number; danceability?: number; bpm?: number; genres?: string[] }> = {
  moody: { energy: 0.35, valence: 0.22, genres: ['ambient', 'trip-hop', 'shoegaze', 'post-punk', 'darkwave', 'indie'] },
  rainy: { energy: 0.3, valence: 0.28, genres: ['ambient', 'acoustic', 'jazz', 'lo-fi', 'folk', 'piano', 'indie'] },
  chill: { energy: 0.32, valence: 0.55, genres: ['chill', 'lo-fi', 'ambient', 'downtempo', 'jazz', 'soul'] },
  night: { energy: 0.4, valence: 0.35, genres: ['synthwave', 'electronic', 'trip-hop', 'jazz', 'r&b', 'ambient'] },
  midnight: { energy: 0.38, valence: 0.32, genres: ['synthwave', 'electronic', 'ambient', 'r&b', 'jazz'] },
  dark: { energy: 0.55, valence: 0.15, genres: ['darkwave', 'goth', 'industrial', 'metal', 'post-punk', 'techno'] },
  dreamy: { energy: 0.42, valence: 0.55, genres: ['dream pop', 'shoegaze', 'synth-pop', 'ambient', 'indie'] },
  workout: { energy: 0.9, danceability: 0.82, bpm: 138, genres: ['electronic', 'hip-hop', 'rock', 'dance', 'metal', 'drum'] },
  gym: { energy: 0.92, danceability: 0.8, bpm: 140, genres: ['electronic', 'hip-hop', 'rock', 'metal', 'dance'] },
  energetic: { energy: 0.88, valence: 0.72, bpm: 132 },
  upbeat: { energy: 0.8, valence: 0.85, danceability: 0.78, genres: ['pop', 'funk', 'disco', 'dance', 'indie pop'] },
  happy: { energy: 0.72, valence: 0.9, danceability: 0.74, genres: ['pop', 'funk', 'soul', 'disco', 'reggae'] },
  focus: { energy: 0.35, valence: 0.5, genres: ['instrumental', 'classical', 'ambient', 'electronic', 'post-rock', 'jazz'] },
  study: { energy: 0.3, valence: 0.5, genres: ['lo-fi', 'ambient', 'classical', 'piano', 'instrumental'] },
  instrumental: { energy: 0.45, genres: ['instrumental', 'classical', 'post-rock', 'jazz', 'ambient', 'soundtrack'] },
  acoustic: { energy: 0.35, valence: 0.55, genres: ['acoustic', 'folk', 'singer-songwriter', 'americana', 'indie folk'] },
  party: { energy: 0.86, valence: 0.82, danceability: 0.88, bpm: 126, genres: ['dance', 'house', 'hip-hop', 'pop', 'funk', 'disco'] },
  sad: { energy: 0.28, valence: 0.15, genres: ['emo', 'folk', 'blues', 'indie', 'acoustic', 'singer-songwriter'] },
  fast: { energy: 0.82, bpm: 148 },
  slow: { energy: 0.28, bpm: 74 },
};

/** Scores how well a track matches a natural-language vibe prompt (0..100). */
export function scoreVibeQuery(query: string, track: IntelligenceTrack): { score: number; matchedHints: string[] } {
  const q = query.toLowerCase().trim();
  if (!q) return { score: 0, matchedHints: [] };
  const tokens = [...new Set(q.split(/[^\p{L}\p{N}+&-]+/u).filter((w) => w.length >= 2))];
  const feats = deriveAcousticFeatures(track);
  const matchedHints: string[] = [];
  let score = 0;

  // Target acoustic profiles from vibe keywords
  const targetEnergy: number[] = [];
  const targetValence: number[] = [];
  const targetDance: number[] = [];
  const targetBpm: number[] = [];
  const preferredGenres = new Set<string>();

  for (const tok of tokens) {
    if (Object.hasOwn(VIBE_PROFILES, tok)) {
      const prof = VIBE_PROFILES[tok]!;
      matchedHints.push(tok);
      if (prof.energy !== undefined) targetEnergy.push(prof.energy);
      if (prof.valence !== undefined) targetValence.push(prof.valence);
      if (prof.danceability !== undefined) targetDance.push(prof.danceability);
      if (prof.bpm !== undefined) targetBpm.push(prof.bpm);
      for (const g of prof.genres ?? []) preferredGenres.add(g);
    }
    // Decade token: 70s, 80s, 90s, 2000s, 2010s, 2020s
    const dec = /^(?:(19|20)?(\d0))s$/.exec(tok);
    if (dec && track.year) {
      const decadeStart = dec[1] ? Number(`${dec[1]}${dec[2]}`) : (Number(dec[2]) >= 50 ? 1900 + Number(dec[2]) : 2000 + Number(dec[2]));
      if (track.year >= decadeStart && track.year < decadeStart + 10) {
        score += 24;
        matchedHints.push(`${decadeStart}s`);
      }
    }
    if ((tok === 'lossless' || tok === 'flac') && track.lossless) {
      score += 18;
      matchedHints.push('lossless');
    }
    if ((tok === 'hires' || tok === 'hi-res' || tok === '24bit') && track.hiRes) {
      score += 22;
      matchedHints.push('hi-res');
    }
  }

  const avg = (arr: number[]) => arr.reduce((s, n) => s + n, 0) / arr.length;
  if (targetEnergy.length) score += (1 - Math.abs(feats.energy - avg(targetEnergy))) * 26;
  if (targetValence.length) score += (1 - Math.abs(feats.valence - avg(targetValence))) * 22;
  if (targetDance.length) score += (1 - Math.abs(feats.danceability - avg(targetDance))) * 18;
  if (targetBpm.length && track.bpm) {
    score += Math.max(0, 1 - Math.abs(track.bpm - avg(targetBpm)) / 60) * 18;
  }

  const trackGenresLower = track.genres.map((g) => g.toLowerCase());
  for (const pg of preferredGenres) {
    if (trackGenresLower.some((tg) => tg.includes(pg) || pg.includes(tg))) {
      score += 14;
      break;
    }
  }

  const hay = `${track.title} ${track.artist} ${track.album ?? ''} ${trackGenresLower.join(' ')}`.toLowerCase();
  for (const tok of tokens) {
    if (tok.length >= 3 && hay.includes(tok)) {
      score += 16;
      if (!matchedHints.includes(tok)) matchedHints.push(tok);
    }
  }

  if (track.liked) score += 4;
  return { score: Math.min(100, Math.round(score)), matchedHints: matchedHints.slice(0, 5) };
}

/** Applies one of the 5 Plexamp-inspired Guest DJ sequencing algorithms to a pool of tracks. */
export function applyGuestDjMode(
  mode: GuestDjMode,
  pool: IntelligenceTrack[],
  opts: { limit?: number; seedTrackId?: string | null } = {},
): IntelligenceTrack[] {
  const limit = Math.max(4, Math.min(80, opts.limit ?? 24));
  if (pool.length === 0) return [];

  switch (mode) {
    case 'time_machine': {
      const dated = [...pool].sort((a, b) => (a.year ?? 2099) - (b.year ?? 2099) || a.artist.localeCompare(b.artist));
      if (dated.length <= limit) return dated.map((t) => ({ ...t, reason: t.year ? `DJ Time Machine · ${t.year}` : 'DJ Time Machine' }));
      // Sample evenly across eras for a smooth chronological journey
      const result: IntelligenceTrack[] = [];
      for (let i = 0; i < limit; i++) {
        const idx = Math.min(dated.length - 1, Math.floor((i * dated.length) / limit));
        const t = dated[idx]!;
        result.push({ ...t, reason: t.year ? `DJ Time Machine · ${t.year}` : 'DJ Time Machine' });
      }
      return result;
    }

    case 'deep_cuts': {
      // Favor artists the user already loves/plays, picking their least-played tracks
      const artistAffinity = new Map<string, number>();
      for (const t of pool) {
        const k = t.artist.toLowerCase();
        artistAffinity.set(k, (artistAffinity.get(k) ?? 0) + t.plays + (t.liked ? 5 : 0));
      }
      const ranked = [...pool]
        .sort((a, b) => {
          const scoreA = (artistAffinity.get(a.artist.toLowerCase()) ?? 0) / (1 + a.plays * 3) + (a.plays === 0 ? 12 : 0);
          const scoreB = (artistAffinity.get(b.artist.toLowerCase()) ?? 0) / (1 + b.plays * 3) + (b.plays === 0 ? 12 : 0);
          return scoreB - scoreA;
        });
      return spaceByArtist(ranked, limit).map((t) => ({
        ...t,
        reason: t.plays === 0 ? 'DJ Deep Cuts · Unplayed gem' : `DJ Deep Cuts · ${t.plays} play${t.plays === 1 ? '' : 's'}`,
      }));
    }

    case 'twofer': {
      const byArtist = new Map<string, IntelligenceTrack[]>();
      for (const t of pool) {
        const k = t.artist.toLowerCase();
        const arr = byArtist.get(k) ?? [];
        arr.push(t);
        byArtist.set(k, arr);
      }
      const eligible = [...byArtist.values()]
        .filter((arr) => arr.length >= 2)
        .sort((a, b) => {
          const sa = a.reduce((s, x) => s + (x.liked ? 5 : 0) + x.plays, 0);
          const sb = b.reduce((s, x) => s + (x.liked ? 5 : 0) + x.plays, 0);
          return sb - sa;
        });
      const out: IntelligenceTrack[] = [];
      for (const tracks of eligible) {
        if (out.length + 2 > limit) break;
        const sorted = [...tracks].sort((a, b) => (b.liked ? 1 : 0) - (a.liked ? 1 : 0) || b.plays - a.plays);
        out.push({ ...sorted[0]!, reason: `DJ Twofer · 1/2 by ${sorted[0]!.artist}` });
        out.push({ ...sorted[1]!, reason: `DJ Twofer · 2/2 by ${sorted[1]!.artist}` });
      }
      if (out.length === 0) return pool.slice(0, limit).map((t) => ({ ...t, reason: 'DJ Twofer' }));
      return out.slice(0, limit);
    }

    case 'contiguous': {
      // Group album suites together in exact disc/track order
      const byAlbum = new Map<string, IntelligenceTrack[]>();
      for (const t of pool) {
        const k = t.workId || `${t.artist}::${t.album ?? ''}`;
        const arr = byAlbum.get(k) ?? [];
        arr.push(t);
        byAlbum.set(k, arr);
      }
      const suites = [...byAlbum.values()]
        .map((arr) => arr.sort((a, b) => (a.discNumber ?? 1) - (b.discNumber ?? 1) || (a.trackNumber ?? 999) - (b.trackNumber ?? 999)))
        .sort((a, b) => b.length - a.length);
      const out: IntelligenceTrack[] = [];
      for (const suite of suites) {
        if (out.length >= limit) break;
        const slice = suite.slice(0, Math.min(4, limit - out.length));
        for (const t of slice) {
          out.push({ ...t, reason: `DJ Contiguous · ${t.album ?? 'Album Suite'}` });
        }
      }
      return out.slice(0, limit);
    }

    case 'stretch':
    default: {
      // Anchor on seed or most-liked tracks, then weave sonically closest bridge tracks between anchors
      const seed = (opts.seedTrackId ? pool.find((t) => t.fileId === opts.seedTrackId) : null)
        ?? pool.find((t) => t.liked)
        ?? pool[0]!;
      const anchors = [seed, ...spaceByArtist(pool.filter((t) => t.fileId !== seed.fileId), Math.max(2, Math.ceil(limit / 2)))];
      const used = new Set<string>();
      const out: IntelligenceTrack[] = [];
      for (let i = 0; i < anchors.length && out.length < limit; i++) {
        const cur = anchors[i]!;
        if (!used.has(cur.fileId)) {
          used.add(cur.fileId);
          out.push({ ...cur, reason: 'DJ Stretch · Anchor' });
        }
        const next = anchors[i + 1];
        if (next && out.length < limit) {
          // Pick best sonic bridge between cur and next
          let bridge: IntelligenceTrack | null = null;
          let bestScore = Number.POSITIVE_INFINITY;
          for (const cand of pool) {
            if (used.has(cand.fileId) || cand.fileId === next.fileId) continue;
            const d = acousticDistance(cur, cand) + acousticDistance(cand, next);
            if (d < bestScore) {
              bestScore = d;
              bridge = cand;
            }
          }
          if (bridge) {
            used.add(bridge.fileId);
            out.push({ ...bridge, reason: `DJ Stretch · Sonic bridge to ${next.artist}` });
          }
        }
      }
      return out.slice(0, limit);
    }
  }
}

function spaceByArtist(tracks: IntelligenceTrack[], limit: number): IntelligenceTrack[] {
  const remaining = [...tracks];
  const out: IntelligenceTrack[] = [];
  const recentArtists: string[] = [];
  while (remaining.length > 0 && out.length < limit) {
    let pickIdx = remaining.findIndex((t) => !recentArtists.includes(t.artist.toLowerCase()));
    if (pickIdx < 0) pickIdx = 0;
    const [picked] = remaining.splice(pickIdx, 1);
    if (!picked) break;
    out.push(picked);
    recentArtists.push(picked.artist.toLowerCase());
    if (recentArtists.length > 3) recentArtists.shift();
  }
  return out;
}

/**
 * Builds a Smart Shuffle queue balancing liked songs, unplayed/deep cuts, artist spacing,
 * and optional 1-in-5 unowned Discovery Injections ready for 30s preview + 1-click Acquire FLAC.
 */
export function buildSmartShuffleQueue(
  owned: IntelligenceTrack[],
  opts: { limit?: number; discoveryInjections?: DiscoveryCandidate[]; injectEvery?: number } = {},
): IntelligenceTrack[] {
  const limit = Math.max(5, Math.min(80, opts.limit ?? 25));
  const injectEvery = Math.max(3, opts.injectEvery ?? 5);
  // Deterministic-friendly weighted score combining favorites + discovery diversity
  const liked = owned.filter((t) => t.liked);
  const deep = owned.filter((t) => !t.liked && t.plays <= 1);
  const rest = owned.filter((t) => !t.liked && t.plays > 1);
  const interleaved: IntelligenceTrack[] = [];
  const maxLen = Math.max(liked.length, deep.length, rest.length);
  for (let i = 0; i < maxLen; i++) {
    if (liked[i]) interleaved.push({ ...liked[i]!, reason: 'Smart Shuffle · Favorite' });
    if (deep[i]) interleaved.push({ ...deep[i]!, reason: 'Smart Shuffle · Deep Cut' });
    if (rest[i]) interleaved.push({ ...rest[i]!, reason: 'Smart Shuffle · Library Gem' });
  }
  const spaced = spaceByArtist(interleaved, limit);
  const injections = (opts.discoveryInjections ?? []).filter((c) => Boolean(c.previewUrl && c.previewUrl.trim()));
  if (injections.length === 0) return spaced;

  const out: IntelligenceTrack[] = [];
  let injIdx = 0;
  for (let i = 0; i < spaced.length && out.length < limit; i++) {
    out.push(spaced[i]!);
    if ((i + 1) % (injectEvery - 1) === 0 && injIdx < injections.length && out.length < limit) {
      const cand = injections[injIdx++]!;
      out.push({
        key: `discovery:${cand.mbid ?? `${cand.artist}::${cand.title}`}`,
        fileId: '',
        workId: '',
        unitId: null,
        mbid: cand.mbid ?? null,
        albumMbid: null,
        artistMbid: cand.artistMbid ?? null,
        title: cand.title,
        artist: cand.artist,
        album: cand.album ?? null,
        year: null,
        discNumber: null,
        trackNumber: null,
        coverUrl: cand.coverUrl ?? null,
        durationMs: 30_000,
        audioFormat: 'PREVIEW',
        bitDepth: null,
        sampleRateKhz: null,
        bitrateKbps: null,
        lossless: false,
        hiRes: false,
        genres: [],
        plays: 0,
        lastPlayedAt: null,
        liked: false,
        trackLufs: null,
        bpm: null,
        energy: null,
        danceability: null,
        valence: null,
        sonicEmbedding: null,
        streamUrl: cand.previewUrl ?? '',
        previewUrl: cand.previewUrl ?? null,
        isDiscoveryInjection: true,
        reason: cand.reason ?? 'Discovery Injection · Preview & Acquire FLAC',
      });
    }
  }
  return out.slice(0, limit);
}

export function buildListeningPersona(input: {
  losslessPct: number;
  hiResPct: number;
  peakHour: number | null;
  uniqueArtists: number;
  totalPlays: number;
}): { title: string; tagline: string } {
  if (input.hiResPct >= 35) {
    return { title: 'Hi-Res Studio Purist', tagline: 'Bit-perfect 24-bit masters are your non-negotiable baseline.' };
  }
  if (input.peakHour !== null && (input.peakHour >= 22 || input.peakHour <= 3)) {
    return { title: 'Midnight Audiophile', tagline: 'Your best listening sessions happen long after the house goes quiet.' };
  }
  if (input.totalPlays > 0 && input.uniqueArtists / Math.max(1, input.totalPlays) >= 0.45) {
    return { title: 'Crate-Digging Explorer', tagline: 'You roam far across artists, eras, and deep album cuts.' };
  }
  if (input.losslessPct >= 70) {
    return { title: 'Lossless Archivist', tagline: 'You curate an heirloom FLAC collection built to outlast streaming.' };
  }
  if (input.peakHour !== null && input.peakHour >= 6 && input.peakHour <= 11) {
    return { title: 'Morning Groove Curator', tagline: 'Coffee and your home library kickstart every single day.' };
  }
  return { title: 'Dedicated Home Listener', tagline: 'Your personal music server is the heartbeat of every room.' };
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Generates a crisp standalone 1080×1350 SVG Muse Wrapped share card (zero native image deps). */
export function renderWrappedCardSvg(data: {
  periodLabel: string;
  personaTitle: string;
  personaTagline: string;
  totalMinutes: number;
  totalPlays: number;
  uniqueArtists: number;
  losslessPct: number;
  hiResPct: number;
  topArtists: { name: string; plays: number }[];
  topTracks: { title: string; artist: string | null; plays: number }[];
}): string {
  const artistsXml = data.topArtists.slice(0, 5).map((a, idx) =>
    `<text x="84" y="${645 + idx * 54}" fill="#ffffff" font-size="30" font-weight="700" font-family="system-ui, -apple-system, sans-serif">${idx + 1}. ${escapeXml(a.name.slice(0, 28))}</text>
     <text x="996" y="${645 + idx * 54}" text-anchor="end" fill="#1db954" font-size="24" font-weight="600" font-family="system-ui, -apple-system, sans-serif">${a.plays} plays</text>`,
  ).join('\n');

  const tracksXml = data.topTracks.slice(0, 5).map((t, idx) =>
    `<text x="84" y="${995 + idx * 54}" fill="#ffffff" font-size="26" font-weight="600" font-family="system-ui, -apple-system, sans-serif">${idx + 1}. ${escapeXml(t.title.slice(0, 32))} <tspan fill="#9aa5b1" font-weight="400">— ${escapeXml((t.artist ?? '').slice(0, 22))}</tspan></text>`,
  ).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b1f15"/>
      <stop offset="55%" stop-color="#090b10"/>
      <stop offset="100%" stop-color="#131024"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.2" cy="0.15" r="0.7">
      <stop offset="0%" stop-color="#1db954" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#1db954" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1080" height="1350" fill="url(#bg)"/>
  <rect width="1080" height="1350" fill="url(#glow)"/>
  <text x="84" y="112" fill="#1db954" font-size="28" font-weight="800" letter-spacing="4" font-family="system-ui, -apple-system, sans-serif">MUSE MUSIC WRAPPED · ${escapeXml(data.periodLabel.toUpperCase())}</text>
  <text x="84" y="196" fill="#ffffff" font-size="64" font-weight="900" font-family="system-ui, -apple-system, sans-serif">${escapeXml(data.personaTitle)}</text>
  <text x="84" y="246" fill="#b4c0cc" font-size="26" font-family="system-ui, -apple-system, sans-serif">${escapeXml(data.personaTagline.slice(0, 74))}</text>

  <rect x="84" y="296" width="288" height="184" rx="24" fill="#ffffff" fill-opacity="0.07"/>
  <text x="116" y="362" fill="#9aa5b1" font-size="22" font-weight="600" font-family="system-ui, sans-serif">MINUTES LISTENED</text>
  <text x="116" y="438" fill="#ffffff" font-size="60" font-weight="900" font-family="system-ui, sans-serif">${data.totalMinutes.toLocaleString()}</text>

  <rect x="396" y="296" width="288" height="184" rx="24" fill="#ffffff" fill-opacity="0.07"/>
  <text x="428" y="362" fill="#9aa5b1" font-size="22" font-weight="600" font-family="system-ui, sans-serif">TRACKS PLAYED</text>
  <text x="428" y="438" fill="#ffffff" font-size="60" font-weight="900" font-family="system-ui, sans-serif">${data.totalPlays.toLocaleString()}</text>

  <rect x="708" y="296" width="288" height="184" rx="24" fill="#ffffff" fill-opacity="0.07"/>
  <text x="740" y="362" fill="#9aa5b1" font-size="22" font-weight="600" font-family="system-ui, sans-serif">LOSSLESS / HI-RES</text>
  <text x="740" y="438" fill="#1db954" font-size="54" font-weight="900" font-family="system-ui, sans-serif">${data.losslessPct}% / ${data.hiResPct}%</text>

  <text x="84" y="576" fill="#1db954" font-size="24" font-weight="800" letter-spacing="3" font-family="system-ui, sans-serif">TOP ARTISTS (${data.uniqueArtists} UNIQUE)</text>
  ${artistsXml}

  <text x="84" y="932" fill="#1db954" font-size="24" font-weight="800" letter-spacing="3" font-family="system-ui, sans-serif">TOP TRACKS</text>
  ${tracksXml}

  <text x="84" y="1296" fill="#6b7785" font-size="22" font-weight="600" font-family="system-ui, sans-serif">Self-hosted with Muse 360 · Own Your Music, Own Your Algorithm</text>
</svg>`;
}

export function musicIntelligenceRoutes(
  app: FastifyInstance,
  { db, fetch: fetchImpl, agg }: { db: pg.Pool; fetch?: Fetch; agg?: Aggregator },
) {
  const fx = fetchImpl ?? fetch;

  async function loadLibraryTracks(
    ownerKey: string,
    viewerId: string | null,
    limit = 800,
    extraOpts: { includeIds?: string[]; onlyMissingFeatures?: boolean } = {},
  ): Promise<IntelligenceTrack[]> {
    const queryRows = async (whereExtra: string, params: unknown[], rowLimit: number) => {
      const { rows } = await db.query<{
        file_id: string;
        work_id: string;
        unit_id: string | null;
        mbid: string | null;
        album_mbid: string | null;
        artist_mbid: string | null;
        title: string;
        artist_name: string;
        album_title: string | null;
        year: number | null;
        disc_number: number | null;
        track_number: number | null;
        cover_url: string | null;
        duration_ms: number | null;
        audio_format: string | null;
        bit_depth: number | null;
        sample_rate_khz: number | null;
        bitrate_kbps: number | null;
        lossless: boolean;
        hi_res: boolean;
        genres: string[] | null;
        plays: number;
        last_played_at: string | null;
        liked: boolean;
        track_lufs: number | null;
        bpm: number | null;
        energy: number | null;
        danceability: number | null;
        valence: number | null;
        sonic_embedding: number[] | null;
      }>(
        `select f.id as file_id,
                w.id as work_id,
                f.unit_ids[1] as unit_id,
                coalesce(u.metadata->>'recordingMbid', u.metadata->>'mbid', ext_t.value) as mbid,
                ext_a.value as album_mbid,
                coalesce(w.metadata->>'artistMbid', ext_ar.value) as artist_mbid,
                coalesce(nullif(u.title, ''), nullif(f.facts->'mediaInfo'->>'title', ''), w.title) as title,
                coalesce(nullif(w.metadata->>'artistName', ''), nullif(f.facts->'mediaInfo'->>'artist', ''), 'Unknown Artist') as artist_name,
                case when w.kind = 'album' then w.title else coalesce(nullif(w.metadata->>'albumTitle', ''), nullif(f.facts->'mediaInfo'->>'album', '')) end as album_title,
                w.year,
                case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int end as disc_number,
                case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end as track_number,
                coalesce(w.metadata->>'poster_path', case when ext_a.value is not null then 'https://coverartarchive.org/release-group/' || ext_a.value || '/front-500' end) as cover_url,
                coalesce((u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int, round(aa.duration_sec * 1000)::int) as duration_ms,
                coalesce(nullif(f.facts->'mediaInfo'->>'musicFormat', ''), substring(lower(f.path) from '\\.([a-z0-9]+)$')) as audio_format,
                ${BIT_DEPTH_SQL} as bit_depth,
                ${SAMPLE_RATE_SQL} as sample_rate_khz,
                ${BITRATE_SQL} as bitrate_kbps,
                ${LOSSLESS_SQL} as lossless,
                ${HIRES_SQL} as hi_res,
                coalesce(array(select jsonb_array_elements_text(coalesce(w.metadata->'genres', '[]'::jsonb))), '{}'::text[]) as genres,
                coalesce(pl.plays, 0)::int as plays,
                pl.last_played_at::text as last_played_at,
                exists (
                  select 1 from music_like ml
                   where ml.owner_key = $1 and ml.kind = 'track' and (ml.file_id = f.id or ml.target_id = f.id::text)
                ) as liked,
                aa.track_lufs,
                aa.bpm,
                aa.energy,
                aa.danceability,
                aa.valence,
                aa.sonic_embedding
           from file f
           join work w on w.id = f.work_id and w.status = 'active' and w.added_at is not null and w.kind in ('album', 'track')
           left join unit u on u.id = f.unit_ids[1]
           left join audio_analysis aa on aa.file_id = f.id
           left join external_id ext_a on ext_a.work_id = w.id and ext_a.provider = 'musicbrainz' and ext_a.namespace = 'release_group' and ext_a.status = 'current'
           left join external_id ext_t on ext_t.work_id = w.id and ext_t.provider = 'musicbrainz' and ext_t.namespace = 'recording' and ext_t.status = 'current'
           left join external_id ext_ar on ext_ar.work_id = w.id and ext_ar.provider = 'musicbrainz' and ext_ar.namespace = 'artist' and ext_ar.status = 'current'
           left join lateral (
             select count(*)::int as plays, max(h.started_at) as last_played_at
               from play_history h
              where h.media_type = 'track'
                and ${visibleTo(2)}
                and ((f.unit_ids[1] is not null and h.unit_id = f.unit_ids[1]) or (f.unit_ids[1] is null and h.work_id = w.id))
           ) pl on true
          where ${streamableAudioSql('f')} ${whereExtra}
          order by liked desc, coalesce(pl.plays, 0) desc, f.id
          limit $${params.length + 1}`,
        [...params, rowLimit],
      );
      return rows.map((r) => {
        const feats = deriveAcousticFeatures({
          trackLufs: r.track_lufs,
          bpm: r.bpm,
          energy: r.energy,
          danceability: r.danceability,
          valence: r.valence,
          genres: r.genres ?? [],
        });
        return {
          key: `file:${r.file_id}`,
          fileId: r.file_id,
          workId: r.work_id,
          unitId: r.unit_id,
          mbid: r.mbid,
          albumMbid: r.album_mbid,
          artistMbid: r.artist_mbid,
          title: r.title,
          artist: r.artist_name,
          album: r.album_title,
          year: r.year,
          discNumber: r.disc_number,
          trackNumber: r.track_number,
          coverUrl: r.cover_url,
          durationMs: r.duration_ms,
          audioFormat: r.audio_format,
          bitDepth: r.bit_depth,
          sampleRateKhz: r.sample_rate_khz,
          bitrateKbps: r.bitrate_kbps,
          lossless: r.lossless,
          hiRes: r.hi_res,
          genres: r.genres ?? [],
          plays: r.plays,
          lastPlayedAt: r.last_played_at,
          liked: r.liked,
          trackLufs: r.track_lufs,
          bpm: r.bpm,
          energy: r.energy ?? feats.energy,
          danceability: r.danceability ?? feats.danceability,
          valence: r.valence ?? feats.valence,
          sonicEmbedding: r.sonic_embedding,
          streamUrl: `/api/music/stream/${encodeURIComponent(r.file_id)}`,
        };
      });
    };

    const missingClause = extraOpts.onlyMissingFeatures
      ? `and aa.file_id is not null and (aa.energy is null or aa.danceability is null or aa.valence is null)`
      : '';
    const base = await queryRows(missingClause, [ownerKey, viewerId], limit);

    const explicitIds = [...new Set((extraOpts.includeIds ?? []).filter((id) => /^[0-9a-f-]{36}$/i.test(id)))];
    if (explicitIds.length > 0) {
      const present = new Set(base.map((t) => t.fileId));
      const missingIds = explicitIds.filter((id) => !present.has(id));
      if (missingIds.length > 0) {
        const extra = await queryRows(`and (f.id = any($3::uuid[]) or w.id = any($3::uuid[]))`, [ownerKey, viewerId, missingIds], missingIds.length * 4);
        for (const t of extra) {
          if (!present.has(t.fileId)) {
            present.add(t.fileId);
            base.push(t);
          }
        }
      }
    }
    return base;
  }

  async function fetchSimilarArtistNames(artistMbid: string | null): Promise<Set<string>> {
    const names = new Set<string>();
    if (!artistMbid) return names;
    try {
      const fromAgg = await agg?.musicSimilarArtists(artistMbid, 20);
      if (fromAgg?.similar?.length) {
        for (const s of fromAgg.similar) names.add(s.name.toLowerCase());
        return names;
      }
      const res = await fx(`https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=${encodeURIComponent(artistMbid)}&algorithm=session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30`, {
        headers: { accept: 'application/json', 'user-agent': 'Muse360/1.0' },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const list = (await res.json()) as { name?: string }[];
        if (Array.isArray(list)) {
          for (const item of list.slice(0, 20)) {
            if (typeof item?.name === 'string' && item.name.trim()) names.add(item.name.trim().toLowerCase());
          }
        }
      }
    } catch {
      // Offline / upstream timeout: graceful Tier-1 local fallback
    }
    return names;
  }

  async function fetchDiscoveryInjections(owned: IntelligenceTrack[], count = 4): Promise<DiscoveryCandidate[]> {
    const ownedArtists = new Set(owned.map((t) => t.artist.toLowerCase()));
    const seedMbids = [...new Set(owned.map((t) => t.artistMbid).filter((x): x is string => Boolean(x)))].slice(0, 3);
    const candidates: DiscoveryCandidate[] = [];
    const seen = new Set<string>();

    for (const mbid of seedMbids) {
      if (candidates.length >= count) break;
      try {
        let similar: { mbid?: string; name: string }[] = [];
        const fromAgg = await agg?.musicSimilarArtists(mbid, 12);
        if (fromAgg?.similar?.length) {
          similar = fromAgg.similar;
        } else {
          const res = await fx(`https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=${encodeURIComponent(mbid)}&algorithm=session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30`, {
            headers: { accept: 'application/json', 'user-agent': 'Muse360/1.0' },
            signal: AbortSignal.timeout(3500),
          });
          if (res.ok) {
            const rows = (await res.json()) as { artist_mbid?: string; name?: string }[];
            if (Array.isArray(rows)) {
              similar = rows.filter((r) => r.name).map((r) => ({ mbid: r.artist_mbid, name: r.name! }));
            }
          }
        }
        for (const sim of similar) {
          if (candidates.length >= count) break;
          const lower = sim.name.toLowerCase();
          if (ownedArtists.has(lower) || seen.has(lower)) continue;
          seen.add(lower);
          // Fetch 30s preview via iTunes (proxied through aggregator /v1/music/preview when configured)
          let previewUrl: string | null = null;
          let trackTitle = `Top Track by ${sim.name}`;
          let albumTitle: string | null = null;
          let coverUrl: string | null = null;
          try {
            const it = await fx(`https://itunes.apple.com/search?term=${encodeURIComponent(sim.name)}&entity=song&limit=1`, {
              signal: AbortSignal.timeout(3000),
            });
            if (it.ok) {
              const j = (await it.json()) as { results?: { trackName?: string; collectionName?: string; previewUrl?: string; artworkUrl100?: string }[] };
              const first = j.results?.[0];
              if (first?.trackName) {
                trackTitle = first.trackName;
                albumTitle = first.collectionName ?? null;
                previewUrl = first.previewUrl ?? null;
                coverUrl = first.artworkUrl100 ? first.artworkUrl100.replace('100x100', '500x500') : null;
              }
            }
          } catch {
            // Skip preview lookup failure
          }
          if (!previewUrl) continue; // Only inject discovery items with a playable 30s preview into queues
          candidates.push({
            title: trackTitle,
            artist: sim.name,
            album: albumTitle,
            artistMbid: sim.mbid ?? null,
            coverUrl,
            previewUrl,
            reason: `Discovery Injection · Similar to your library`,
          });
        }
      } catch {
        // Continue with remaining seeds
      }
    }
    return candidates;
  }

  // ---------- 1. Entity / Mood / Decade Radio & Infinite Autoplay ----------
  app.post<{
    Body: {
      kind?: 'track' | 'artist' | 'album' | 'genre' | 'decade' | 'mood';
      seedId?: string;
      query?: string;
      excludeFileIds?: string[];
      limit?: number;
    };
  }>('/api/music/radio/seed', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { enum: ['track', 'artist', 'album', 'genre', 'decade', 'mood'] },
          seedId: { type: 'string', maxLength: 160 },
          query: { type: 'string', maxLength: 160 },
          excludeFileIds: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 300 },
          limit: { type: 'integer', minimum: 4, maximum: 60 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    const limit = req.body.limit ?? 20;
    const exclude = new Set(req.body.excludeFileIds ?? []);
    const kind = req.body.kind ?? 'track';
    const pool = await loadLibraryTracks(ownerKey, viewerId, 800, {
      includeIds: req.body.seedId ? [req.body.seedId] : undefined,
    });
    const eligible = pool.filter((t) => !exclude.has(t.fileId));

    let seedTrack: IntelligenceTrack | undefined;
    if (kind === 'track' && req.body.seedId) {
      seedTrack = pool.find((t) => t.fileId === req.body.seedId || t.workId === req.body.seedId);
    } else if (kind === 'album' && req.body.seedId) {
      seedTrack = pool.find((t) => t.workId === req.body.seedId);
    } else if (kind === 'artist' && (req.body.seedId || req.body.query)) {
      const q = (req.body.query ?? req.body.seedId ?? '').toLowerCase();
      seedTrack = pool.find((t) => t.artistMbid === req.body.seedId || t.artist.toLowerCase().includes(q));
    }

    if (kind === 'mood' && req.body.query) {
      const scored = eligible
        .map((t) => ({ track: t, vibe: scoreVibeQuery(req.body.query!, t) }))
        .sort((a, b) => b.vibe.score - a.vibe.score);
      const tracks = spaceByArtist(scored.map((x) => ({
        ...x.track,
        reason: x.vibe.matchedHints.length ? `Mood Radio · ${x.vibe.matchedHints.join(', ')}` : `Mood Radio · ${req.body.query}`,
      })), limit);
      return { kind, label: `${req.body.query} Radio`, tracks };
    }

    if (kind === 'genre' && req.body.query) {
      const gq = req.body.query.toLowerCase();
      const matched = eligible.filter((t) => t.genres.some((g) => g.toLowerCase().includes(gq)));
      const tracks = spaceByArtist(matched.length ? matched : eligible, limit).map((t) => ({ ...t, reason: `${req.body.query} Radio` }));
      return { kind, label: `${req.body.query} Radio`, tracks };
    }

    if (kind === 'decade' && req.body.query) {
      const decNum = Number(req.body.query.replace(/\D/g, ''));
      const startYear = decNum >= 1950 ? decNum : (decNum >= 50 ? 1900 + decNum : 2000 + decNum);
      const matched = eligible.filter((t) => t.year && t.year >= startYear && t.year < startYear + 10);
      const tracks = spaceByArtist(matched.length ? matched : eligible, limit).map((t) => ({ ...t, reason: `${startYear}s Radio` }));
      return { kind, label: `${startYear}s Radio`, tracks };
    }

    const anchor = seedTrack ?? eligible[0];
    if (!anchor) return { kind, label: 'Muse Radio', tracks: [] };

    const similarArtists = await fetchSimilarArtistNames(anchor.artistMbid);
    const ranked = eligible
      .filter((t) => t.fileId !== anchor.fileId)
      .map((t) => {
        const dist = acousticDistance(anchor, t);
        let simScore = (1 - dist) * 60;
        if (similarArtists.has(t.artist.toLowerCase())) simScore += 28;
        if (t.artist.toLowerCase() === anchor.artist.toLowerCase()) simScore += 16;
        if (anchor.year && t.year && Math.abs(anchor.year - t.year) <= 6) simScore += 10;
        if (t.liked) simScore += 6;
        // Diversity penalty for recently overplayed tracks
        simScore -= Math.min(12, t.plays * 0.5);
        return { track: t, simScore };
      })
      .sort((a, b) => b.simScore - a.simScore);

    const tracks = spaceByArtist(ranked.map((r) => ({
      ...r.track,
      reason: similarArtists.has(r.track.artist.toLowerCase())
        ? `Similar to ${anchor.artist}`
        : `Sonic match · ${Math.max(50, Math.min(99, Math.round(r.simScore)))}%`,
    })), limit);

    return {
      kind,
      label: kind === 'artist' ? `${anchor.artist} Radio` : `${anchor.title} Radio`,
      seed: { fileId: anchor.fileId, title: anchor.title, artist: anchor.artist },
      tracks,
    };
  });

  app.post<{
    Body: { recentFileIds?: string[]; seedFileId?: string; limit?: number };
  }>('/api/music/autoplay/next', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          recentFileIds: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 200 },
          seedFileId: { type: 'string', maxLength: 80 },
          limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    const limit = req.body.limit ?? 8;
    const exclude = new Set(req.body.recentFileIds ?? []);
    const pool = await loadLibraryTracks(ownerKey, viewerId, 600, {
      includeIds: req.body.seedFileId ? [req.body.seedFileId] : undefined,
    });
    const anchor = (req.body.seedFileId ? pool.find((t) => t.fileId === req.body.seedFileId) : null)
      ?? pool.find((t) => exclude.has(t.fileId))
      ?? pool[0];
    if (!anchor) return { tracks: [] };

    const eligible = pool.filter((t) => t.fileId !== anchor.fileId && !exclude.has(t.fileId));
    const similarArtists = await fetchSimilarArtistNames(anchor.artistMbid);
    const ranked = eligible
      .map((t) => ({
        track: t,
        score: (1 - acousticDistance(anchor, t)) * 65 + (similarArtists.has(t.artist.toLowerCase()) ? 24 : 0) + (t.liked ? 5 : 0),
      }))
      .sort((a, b) => b.score - a.score);

    const tracks = spaceByArtist(
      ranked.map((r) => ({ ...r.track, reason: `Infinite Autoplay · from ${anchor.artist}` })),
      limit,
    );
    return { seed: { fileId: anchor.fileId, title: anchor.title, artist: anchor.artist }, tracks };
  });

  // ---------- 2. Guest DJs & Smart Shuffle ----------
  app.post<{
    Body: { mode: GuestDjMode; seedTrackId?: string; genre?: string; limit?: number };
  }>('/api/music/dj/session', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['mode'],
        properties: {
          mode: { enum: ['stretch', 'deep_cuts', 'time_machine', 'twofer', 'contiguous'] },
          seedTrackId: { type: 'string', maxLength: 80 },
          genre: { type: 'string', maxLength: 80 },
          limit: { type: 'integer', minimum: 4, maximum: 80 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    let pool = await loadLibraryTracks(ownerKey, viewerId, 800, {
      includeIds: req.body.seedTrackId ? [req.body.seedTrackId] : undefined,
    });
    if (req.body.genre?.trim()) {
      const g = req.body.genre.trim().toLowerCase();
      const filtered = pool.filter((t) => t.genres.some((x) => x.toLowerCase().includes(g)));
      if (filtered.length >= 4) pool = filtered;
    }
    const tracks = applyGuestDjMode(req.body.mode, pool, {
      limit: req.body.limit ?? 24,
      seedTrackId: req.body.seedTrackId ?? null,
    });
    const labels: Record<GuestDjMode, string> = {
      stretch: 'DJ Stretch',
      deep_cuts: 'DJ Deep Cuts',
      time_machine: 'DJ Time Machine',
      twofer: 'DJ Twofer',
      contiguous: 'DJ Contiguous',
    };
    return { mode: req.body.mode, label: labels[req.body.mode], tracks };
  });

  app.post<{
    Body: { injectDiscovery?: boolean; limit?: number; genre?: string };
  }>('/api/music/dj/smart-shuffle', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          injectDiscovery: { type: 'boolean' },
          limit: { type: 'integer', minimum: 5, maximum: 80 },
          genre: { type: 'string', maxLength: 80 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    let pool = await loadLibraryTracks(ownerKey, viewerId, 600);
    if (req.body.genre?.trim()) {
      const g = req.body.genre.trim().toLowerCase();
      const filtered = pool.filter((t) => t.genres.some((x) => x.toLowerCase().includes(g)));
      if (filtered.length >= 4) pool = filtered;
    }
    const inject = req.body.injectDiscovery !== false;
    const injections = inject ? await fetchDiscoveryInjections(pool, 5) : [];
    const tracks = buildSmartShuffleQueue(pool, {
      limit: req.body.limit ?? 25,
      discoveryInjections: injections,
      injectEvery: 5,
    });
    return {
      injectDiscovery: inject,
      injectedCount: tracks.filter((t) => t.isDiscoveryInjection).length,
      tracks,
    };
  });

  // ---------- 3. 2-Tier Sonic Intelligence: Sonic Adventures, Vibe Search & Sidecar Config ----------
  app.post<{
    Body: { startFileId: string; endFileId: string; steps?: number };
  }>('/api/music/sonic/adventure', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['startFileId', 'endFileId'],
        properties: {
          startFileId: { type: 'string', format: 'uuid' },
          endFileId: { type: 'string', format: 'uuid' },
          steps: { type: 'integer', minimum: 2, maximum: 20 },
        },
      },
    },
  }, async (req, reply) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    const pool = await loadLibraryTracks(ownerKey, viewerId, 800, {
      includeIds: [req.body.startFileId, req.body.endFileId],
    });
    const path = computeSonicAdventurePath(pool, req.body.startFileId, req.body.endFileId, req.body.steps ?? 8);
    if (path.length === 0) {
      return reply.code(404).send({ error: 'Start or destination track was not found in your library.' });
    }
    return {
      steps: path.length,
      tracks: path,
    };
  });

  app.post<{
    Body: { query: string; limit?: number };
  }>('/api/music/sonic/vibe', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 160 },
          limit: { type: 'integer', minimum: 4, maximum: 60 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    const limit = req.body.limit ?? 20;
    const pool = await loadLibraryTracks(ownerKey, viewerId, 800);
    const sidecarCfg = await getSetting<{ url?: string; provider?: string }>(db, 'music.sonic.sidecar');
    let sidecarVector: number[] | null = null;
    let sidecarMatchedCount = 0;

    if (sidecarCfg?.provider !== 'builtin' && sidecarCfg?.url) {
      try {
        const safeUrl = await assertSafeSpeakerUrl(sidecarCfg.url);
        const embedUrl = new URL('/embed-text', safeUrl);
        const { res } = await safeSpeakerFetch(embedUrl.href, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: req.body.query }),
          timeoutMs: 4000,
        });
        if (res.ok) {
          const j = (await res.json()) as { embedding?: number[] };
          if (Array.isArray(j.embedding) && j.embedding.length >= 16) {
            sidecarVector = j.embedding.map(Number).filter(Number.isFinite);
          }
        }
      } catch {
        // Sidecar unreachable: seamlessly fall back to Tier 1 built-in acoustic/vibe scoring
      }
    }

    const scored = pool.map((t) => {
      const base = scoreVibeQuery(req.body.query, t);
      let finalScore = base.score;
      if (sidecarVector && t.sonicEmbedding && t.sonicEmbedding.length === sidecarVector.length) {
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let i = 0; i < sidecarVector.length; i++) {
          dot += sidecarVector[i]! * t.sonicEmbedding[i]!;
          na += sidecarVector[i]! * sidecarVector[i]!;
          nb += t.sonicEmbedding[i]! * t.sonicEmbedding[i]!;
        }
        const cos = na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
        finalScore = Math.round(Math.max(0, Math.min(100, ((cos + 1) / 2) * 75 + base.score * 0.25)));
        sidecarMatchedCount += 1;
      }
      return {
        track: {
          ...t,
          reason: base.matchedHints.length
            ? `Vibe match (${finalScore}%) · ${base.matchedHints.join(', ')}`
            : `Vibe match (${finalScore}%)`,
        },
        score: finalScore,
      };
    }).sort((a, b) => b.score - a.score);

    const tier: 'builtin' | 'sidecar' = sidecarMatchedCount > 0 ? 'sidecar' : 'builtin';

    return {
      query: req.body.query,
      tier,
      tracks: spaceByArtist(scored.map((s) => s.track), limit),
    };
  });

  app.get('/api/music/sonic/config', async (req) => {
    const cfg = (await getSetting<{ url?: string; provider?: string }>(db, 'music.sonic.sidecar')) ?? {};
    const { rows: [counts] } = await db.query<{ analyzed: number; embedded: number }>(
      `select count(*)::int as analyzed, count(sonic_embedding)::int as embedded from audio_analysis`,
    );
    let safeDisplayedUrl = '';
    if (isAdminUser(req.user) && cfg.url) {
      try {
        const u = new URL(cfg.url);
        u.username = '';
        u.password = '';
        safeDisplayedUrl = u.href;
      } catch {
        safeDisplayedUrl = '';
      }
    }
    return {
      sidecarUrl: safeDisplayedUrl,
      configured: Boolean(cfg.url),
      provider: cfg.provider ?? 'builtin',
      analyzedTracks: counts?.analyzed ?? 0,
      embeddedTracks: counts?.embedded ?? 0,
    };
  });

  app.put<{
    Body: { sidecarUrl?: string; provider?: 'builtin' | 'sidecar' | 'audiomuse' };
  }>('/api/music/sonic/config', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sidecarUrl: { type: 'string', maxLength: 300 },
          provider: { enum: ['builtin', 'sidecar', 'audiomuse'] },
        },
      },
    },
  }, async (req, reply) => {
    if (!isAdminUser(req.user)) return reply.code(403).send({ error: 'Only admins can configure the Sonic AI sidecar' });
    const rawUrl = (req.body.sidecarUrl ?? '').trim();
    let normalizedUrl = '';
    if (rawUrl) {
      try {
        const checked = await assertSafeSpeakerUrl(rawUrl);
        normalizedUrl = checked.href;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message || 'Invalid sidecar URL' });
      }
    }
    const next = { url: normalizedUrl, provider: normalizedUrl ? (req.body.provider ?? 'sidecar') : 'builtin' };
    await setSetting(db, 'music.sonic.sidecar', next);
    return { ok: true, sidecarUrl: next.url, provider: next.provider };
  });

  app.post('/api/music/sonic/backfill', async (req, reply) => {
    if (!isAdminUser(req.user)) return reply.code(403).send({ error: 'Only admins can run sonic backfill' });
    const ownerKey = ownerKeyOf(req.user);
    const pool = await loadLibraryTracks(ownerKey, req.user?.id ?? null, 1000, { onlyMissingFeatures: true });
    let updated = 0;
    for (const t of pool) {
      const feats = deriveAcousticFeatures({
        trackLufs: t.trackLufs,
        bpm: t.bpm,
        genres: t.genres,
      });
      const res = await db.query(
        `update audio_analysis
            set energy = coalesce(energy, $2),
                danceability = coalesce(danceability, $3),
                valence = coalesce(valence, $4)
          where file_id = $1
            and (energy is null or danceability is null or valence is null)`,
        [t.fileId, feats.energy, feats.danceability, feats.valence],
      );
      updated += res.rowCount ?? 0;
    }
    return { ok: true, updated, scanned: pool.length };
  });

  // ---------- 4. Expanded Personalized Mixes (Daily Mixes 1-6 + On Repeat + Rewind + Time Capsule + Lossless Showcase) ----------
  app.get('/api/music/mixes/expanded', async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user?.id ?? null;
    const pool = await loadLibraryTracks(ownerKey, viewerId, 800);
    if (pool.length === 0) return { mixes: [] };

    const palette = ['#1db954', '#38bdf8', '#a855f7', '#f59e0b', '#ec4899', '#14b8a6'];
    const mixes: {
      id: string;
      kind: 'daily' | 'on_repeat' | 'repeat_rewind' | 'time_capsule' | 'lossless_showcase';
      title: string;
      subtitle: string;
      reason: string;
      accent: string;
      covers: string[];
      tracks: IntelligenceTrack[];
    }[] = [];

    // Cluster top genres into Daily Mix 1..6
    const genreCounts = new Map<string, number>();
    for (const t of pool) {
      const weight = 1 + t.plays + (t.liked ? 3 : 0);
      for (const g of t.genres) {
        const clean = g.trim();
        if (clean) genreCounts.set(clean, (genreCounts.get(clean) ?? 0) + weight);
      }
    }
    const topGenres = [...genreCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g]) => g);
    for (let i = 0; i < topGenres.length; i++) {
      const g = topGenres[i]!;
      const subset = spaceByArtist(
        pool.filter((t) => t.genres.some((x) => x.toLowerCase() === g.toLowerCase())),
        18,
      );
      if (subset.length < 3) continue;
      mixes.push({
        id: `daily-mix-${i + 1}`,
        kind: 'daily',
        title: `Daily Mix ${i + 1}`,
        subtitle: g,
        reason: `Clustered around ${g} favorites & deep cuts`,
        accent: palette[i % palette.length]!,
        covers: [...new Set(subset.map((x) => x.coverUrl).filter((c): c is string => Boolean(c)))].slice(0, 4),
        tracks: subset,
      });
    }

    // On Repeat (most played tracks)
    const onRepeat = spaceByArtist([...pool].filter((t) => t.plays > 0).sort((a, b) => b.plays - a.plays), 20);
    if (onRepeat.length >= 2) {
      mixes.push({
        id: 'on-repeat',
        kind: 'on_repeat',
        title: 'On Repeat',
        subtitle: 'Songs you cannot stop playing',
        reason: 'Ranked by your top play counts',
        accent: '#f43f5e',
        covers: [...new Set(onRepeat.map((x) => x.coverUrl).filter((c): c is string => Boolean(c)))].slice(0, 4),
        tracks: onRepeat,
      });
    }

    // Repeat Rewind (liked or played previously, not played recently)
    const rewind = spaceByArtist(
      [...pool]
        .filter((t) => t.liked || t.plays > 0)
        .sort((a, b) => (a.lastPlayedAt ?? '').localeCompare(b.lastPlayedAt ?? '')),
      20,
    );
    if (rewind.length >= 2) {
      mixes.push({
        id: 'repeat-rewind',
        kind: 'repeat_rewind',
        title: 'Repeat Rewind',
        subtitle: 'Past favorites worth rediscovering',
        reason: 'Old favorites resting at the back of your shelf',
        accent: '#8b5cf6',
        covers: [...new Set(rewind.map((x) => x.coverUrl).filter((c): c is string => Boolean(c)))].slice(0, 4),
        tracks: rewind,
      });
    }

    // Time Capsule (classic / earliest years in library)
    const classic = spaceByArtist(
      [...pool].filter((t) => t.year && t.year <= new Date().getFullYear() - 10).sort((a, b) => (a.year ?? 2099) - (b.year ?? 2099)),
      20,
    );
    if (classic.length >= 2) {
      mixes.push({
        id: 'time-capsule',
        kind: 'time_capsule',
        title: 'Time Capsule',
        subtitle: 'Throwbacks from your archive',
        reason: 'Timeless cuts from earlier decades',
        accent: '#eab308',
        covers: [...new Set(classic.map((x) => x.coverUrl).filter((c): c is string => Boolean(c)))].slice(0, 4),
        tracks: classic,
      });
    }

    // Lossless Showcase (Hi-Res & FLAC gems)
    const lossless = spaceByArtist(
      [...pool].filter((t) => t.lossless).sort((a, b) => (b.hiRes ? 1 : 0) - (a.hiRes ? 1 : 0) || (b.sampleRateKhz ?? 0) - (a.sampleRateKhz ?? 0)),
      20,
    );
    if (lossless.length >= 2) {
      mixes.push({
        id: 'lossless-showcase',
        kind: 'lossless_showcase',
        title: 'Lossless Showcase',
        subtitle: '24-bit Hi-Res & studio FLAC masters',
        reason: 'Highest-resolution recordings in your library',
        accent: '#06b6d4',
        covers: [...new Set(lossless.map((x) => x.coverUrl).filter((c): c is string => Boolean(c)))].slice(0, 4),
        tracks: lossless,
      });
    }

    return { mixes };
  });

  // ---------- 5. Interactive Muse Wrapped & Shareable SVG Card ----------
  async function computeWrapped(user: User | undefined, period: 'month' | 'year' | 'all', yearParam?: number) {
    const viewerId = user?.id ?? null;
    const now = new Date();
    const targetYear = yearParam && yearParam >= 2000 && yearParam <= 2100 ? yearParam : now.getFullYear();

    let since: Date;
    let until: Date = new Date(now.getTime() + 86_400_000);
    let periodLabel: string;
    if (period === 'month') {
      since = new Date(now.getTime() - 30 * 86_400_000);
      periodLabel = 'Last 30 Days';
    } else if (period === 'all') {
      since = new Date('2000-01-01T00:00:00Z');
      periodLabel = 'All Time';
    } else {
      since = new Date(Date.UTC(targetYear, 0, 1));
      until = new Date(Date.UTC(targetYear + 1, 0, 1));
      periodLabel = `${targetYear}`;
    }

    // Personal Wrapped filters strictly to the signed-in listener's own linked accounts (never another user's shared activity)
    const visibleSql = `($3::uuid is null or h.account in (select a from app_user, unnest(array[plex_id, jellyfin_id, 'muse:' || id::text]) a where a is not null and id = $3::uuid))`;

    const [summaryRes, topArtistsRes, topAlbumsRes, topTracksRes, hoursRes, daysRes, qualityRes] = await Promise.all([
      db.query<{ plays: number; minutes: number; unique_artists: number; unique_tracks: number }>(
        `select count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes,
                count(distinct lower(coalesce(nullif(h.show_title, ''), 'unknown')))::int as unique_artists,
                count(distinct coalesce(h.unit_id::text, lower(coalesce(h.show_title, '')) || '::' || lower(coalesce(h.title, ''))))::int as unique_tracks
           from play_history h
          where h.media_type = 'track' and h.started_at >= $1 and h.started_at < $2 and ${visibleSql}`,
        [since.toISOString(), until.toISOString(), viewerId],
      ),
      db.query<{ name: string; plays: number; minutes: number }>(
        `select coalesce(nullif(h.show_title, ''), 'Unknown artist') as name,
                count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes
           from play_history h
          where h.media_type = 'track' and h.started_at >= $1 and h.started_at < $2 and ${visibleSql}
          group by 1 order by plays desc, minutes desc limit 10`,
        [since.toISOString(), until.toISOString(), viewerId],
      ),
      db.query<{ title: string; artist: string | null; plays: number; minutes: number }>(
        `select coalesce(max(case when w.kind = 'album' then w.title end), max(nullif(h.album_title, '')), 'Singles') as title,
                coalesce(max(case when w.kind = 'album' then w.metadata->>'artistName' end), max(nullif(h.show_title, ''))) as artist,
                count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes
           from play_history h
           left join work w on w.id = h.work_id
          where h.media_type = 'track' and h.started_at >= $1 and h.started_at < $2 and ${visibleSql}
          group by case
            when w.kind = 'album' then 'work:' || w.id::text
            else 'meta:' || lower(coalesce(nullif(trim(h.show_title), ''), '')) || '::' || lower(coalesce(nullif(trim(h.album_title), ''), 'singles'))
          end
          order by plays desc, minutes desc limit 10`,
        [since.toISOString(), until.toISOString(), viewerId],
      ),
      db.query<{ title: string; artist: string | null; album: string | null; plays: number; minutes: number }>(
        `select coalesce(max(u.title), max(h.title), 'Untitled') as title,
                coalesce(max(w.metadata->>'artistName'), max(nullif(h.show_title, ''))) as artist,
                coalesce(max(case when w.kind = 'album' then w.title end), max(nullif(h.album_title, ''))) as album,
                count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes
           from play_history h
           left join unit u on u.id = h.unit_id
           left join work w on w.id = h.work_id
          where h.media_type = 'track' and h.started_at >= $1 and h.started_at < $2 and ${visibleSql}
          group by coalesce(h.unit_id::text, lower(coalesce(h.show_title, '')) || '::' || lower(coalesce(h.title, '')))
          order by plays desc, minutes desc limit 10`,
        [since.toISOString(), until.toISOString(), viewerId],
      ),
      db.query<{ hour: number; plays: number }>(
        `select extract(hour from h.started_at)::int as hour, count(*)::int as plays
           from play_history h
          where h.media_type = 'track' and h.started_at >= $1 and h.started_at < $2 and ${visibleSql}
          group by 1 order by 1`,
        [since.toISOString(), until.toISOString(), viewerId],
      ),
      db.query<{ day: string }>(
        `select distinct to_char(date_trunc('day', h.started_at), 'YYYY-MM-DD') as day
           from play_history h
          where h.media_type = 'track' and h.started_at >= $1 and h.started_at < $2 and ${visibleSql}
          order by 1`,
        [since.toISOString(), until.toISOString(), viewerId],
      ),
      db.query<{ total: number; lossless: number; hires: number }>(
        `select count(*)::int as total,
                count(*) filter (where ${LOSSLESS_SQL})::int as lossless,
                count(*) filter (where ${HIRES_SQL})::int as hires
           from file f
           join work w on w.id = f.work_id and w.status = 'active' and w.added_at is not null and w.kind in ('album', 'track')
          where ${streamableAudioSql('f')}`,
      ),
    ]);

    const summary = summaryRes.rows[0] ?? { plays: 0, minutes: 0, unique_artists: 0, unique_tracks: 0 };
    const hourlyMap = new Map(hoursRes.rows.map((r) => [r.hour, r.plays]));
    const listeningClock = Array.from({ length: 24 }, (_, hour) => ({ hour, plays: hourlyMap.get(hour) ?? 0 }));
    const peakHour: number | null = summary.plays > 0
      ? listeningClock.reduce((best, cur) => (cur.plays > best.plays ? cur : best), { hour: 0, plays: -1 }).hour
      : null;

    // Compute longest consecutive listening streak (in days)
    let longestStreakDays = 0;
    let curStreak = 0;
    let prevDayMs: number | null = null;
    for (const row of daysRes.rows) {
      const ms = Date.parse(`${row.day}T00:00:00Z`);
      if (prevDayMs !== null && ms - prevDayMs === 86_400_000) {
        curStreak += 1;
      } else {
        curStreak = 1;
      }
      if (curStreak > longestStreakDays) longestStreakDays = curStreak;
      prevDayMs = ms;
    }

    const q = qualityRes.rows[0] ?? { total: 0, lossless: 0, hires: 0 };
    const losslessPct = q.total > 0 ? Math.round((100 * q.lossless) / q.total) : 0;
    const hiResPct = q.total > 0 ? Math.round((100 * q.hires) / q.total) : 0;
    const persona = buildListeningPersona({
      losslessPct,
      hiResPct,
      peakHour,
      uniqueArtists: summary.unique_artists,
      totalPlays: summary.plays,
    });

    return {
      period,
      periodLabel,
      year: targetYear,
      persona,
      summary: {
        totalPlays: summary.plays,
        totalMinutes: summary.minutes,
        totalHours: Number((summary.minutes / 60).toFixed(1)),
        uniqueArtists: summary.unique_artists,
        uniqueTracks: summary.unique_tracks,
        activeDays: daysRes.rows.length,
        longestStreakDays,
        peakHour,
      },
      audioPride: {
        totalFiles: q.total,
        losslessFiles: q.lossless,
        hiResFiles: q.hires,
        losslessPct,
        hiResPct,
      },
      listeningClock,
      topArtists: topArtistsRes.rows,
      topAlbums: topAlbumsRes.rows,
      topTracks: topTracksRes.rows,
      cardSvgUrl: `/api/music/wrapped/card.svg?period=${encodeURIComponent(period)}&year=${targetYear}`,
    };
  }

  app.get<{ Querystring: { period?: 'month' | 'year' | 'all'; year?: string } }>('/api/music/wrapped', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          period: { enum: ['month', 'year', 'all'] },
          year: { type: 'string', pattern: '^\\d{4}$' },
        },
      },
    },
  }, async (req) => {
    const period = req.query.period ?? 'year';
    const year = req.query.year ? Number(req.query.year) : undefined;
    return computeWrapped(req.user, period, year);
  });

  app.get<{ Querystring: { period?: 'month' | 'year' | 'all'; year?: string } }>('/api/music/wrapped/card.svg', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          period: { enum: ['month', 'year', 'all'] },
          year: { type: 'string', pattern: '^\\d{4}$' },
        },
      },
    },
  }, async (req, reply) => {
    const period = req.query.period ?? 'year';
    const year = req.query.year ? Number(req.query.year) : undefined;
    const wrapped = await computeWrapped(req.user, period, year);
    const svg = renderWrappedCardSvg({
      periodLabel: wrapped.periodLabel,
      personaTitle: wrapped.persona.title,
      personaTagline: wrapped.persona.tagline,
      totalMinutes: wrapped.summary.totalMinutes,
      totalPlays: wrapped.summary.totalPlays,
      uniqueArtists: wrapped.summary.uniqueArtists,
      losslessPct: wrapped.audioPride.losslessPct,
      hiResPct: wrapped.audioPride.hiResPct,
      topArtists: wrapped.topArtists,
      topTracks: wrapped.topTracks,
    });
    return reply
      .header('content-type', 'image/svg+xml; charset=utf-8')
      .header('content-disposition', `inline; filename="muse-wrapped-${wrapped.periodLabel.toLowerCase().replace(/\s+/g, '-')}.svg"`)
      .send(svg);
  });
}
