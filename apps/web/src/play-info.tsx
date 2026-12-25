import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { api, useApi } from './api.ts';
import { browserProfile } from './player-profile.ts';

// What a viewer wants to know before pressing Play: what will start and from where, whether this device plays the
// file as it is, which versions there are, and the languages it carries. Shown under the Play button of a film, a
// show (for the episode Play starts) and a season. Everything here is read from routes the player itself uses.

type Target = {
  unit: { id: string; season: number; episode: number; title: string | null } | null;
  file: { id: string; durationMs: number | null } | null; positionMs: number; watched: boolean;
};
type Decision = {
  decision: 'direct play' | 'remux' | 'transcode audio' | 'transcode'; reasons: { code: string; message: string }[]; refusal?: string | null;
  mayConvert: boolean; canEncode: boolean; container: string | null; videoHeight: number | null; convert: { height?: number | null } | null;
  audio: { index: number; codec: string | null; language: string | null; channels: number | null }[];
  subtitles: { index: number; language: string | null; isForced: boolean; isHearingImpaired: boolean }[];
};
type Stream = { kind: 'video' | 'audio' | 'subtitle'; codec: string | null; width: number | null; height: number | null; hdr: string[] | null; channels: number | null; language: string | null; isDefault: boolean };
type FileStreams = { fileId: string; unitIds: string[]; size: number | null; durationMs?: number | null; extra?: string | null; name?: string | null; streams: Stream[] };

const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(undefined, { type: 'language' }) : undefined;
const language = (code: string | null) => {
  if (!code || code === 'und') return 'Unknown language';
  try { return names?.of(code) ?? code; } catch { return code; }
};
const CODEC: Record<string, string> = {
  h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4', vc1: 'VC-1',
  aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS', flac: 'FLAC', opus: 'Opus', mp3: 'MP3',
};
const HDR: Record<string, string> = { dv: 'Dolby Vision', hdr10plus: 'HDR10+', hdr10: 'HDR10', hlg: 'HLG' };
const channels = (n: number | null) => (n == null ? '' : n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} channels`);
const codec = (c: string | null) => (c ? CODEC[c] ?? c.toUpperCase() : '');
const clock = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
};
/** Each language once, in the file's order, with what sets a track apart in brackets. */
const unique = (list: string[]) => [...new Set(list)];

/** The languages a file carries, each once: what an episode row says under its title. */
export function tracksText(streams: Stream[]) {
  const of = (kind: Stream['kind']) => unique(streams.filter((s) => s.kind === kind).map((s) => language(s.language)));
  const audio = of('audio'), subs = of('subtitle');
  return [audio.length ? `Audio: ${audio.join(', ')}` : '', subs.length ? `Subtitles: ${subs.join(', ')}` : ''].filter(Boolean).join('. ');
}
export { clock as playClock };
export type { FileStreams };

/** The usual name for a picture size. A wide film is 1920 across and only 800 high, and is still called 1080p. */
const lines = (v: Stream) => {
  const w = v.width ?? 0;
  return w >= 3800 ? '2160p' : w >= 2500 ? '1440p' : w >= 1900 ? '1080p' : w >= 1260 ? '720p' : v.height ? `${v.height}p` : '';
};
/** The file an episode's row describes: the largest, which Play starts too unless this person is part way through another. */
export const playedFile = <F extends { unitIds: string[]; size: number | null }>(files: F[] | undefined, unitId: string) =>
  files?.filter((f) => f.unitIds.includes(unitId)).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
const length = (ms: number) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} sec` : `${Math.round(ms / 60000)} min`);
const left = (ms: number) => {
  const min = Math.max(1, Math.round(ms / 60000));
  return min >= 60 ? `${Math.floor(min / 60)} hr ${min % 60} min left` : ms < 60000 ? 'under a minute left' : `${min} min left`;
};

/** One file in a few words: 2160p HEVC, Dolby Vision, Dolby TrueHD 7.1. */
export function versionText(streams: Stream[]) {
  const v = streams.find((s) => s.kind === 'video');
  const a = streams.find((s) => s.kind === 'audio' && s.isDefault) ?? streams.find((s) => s.kind === 'audio');
  return [
    v && [lines(v), codec(v.codec)].filter(Boolean).join(' '),
    v?.hdr?.length ? HDR[v.hdr[0]!] ?? v.hdr[0] : '',
    a && [codec(a.codec), channels(a.channels)].filter(Boolean).join(' '),
  ].filter(Boolean).join(', ');
}

export function PlayInfo({ workId, unitId }: { workId: string; unitId?: string }) {
  const { data: target } = useApi<Target>(`/video/play/${workId}${unitId ? `?unit=${unitId}` : ''}`, ['activity', 'watched']);
  const { data: all } = useApi<FileStreams[]>(`/works/${workId}/streams`);
  // Trailers and other extras are listed on their own; they are not versions of the film.
  const files = all?.filter((f) => !f.extra);
  const extras = <Extras workId={workId} files={all?.filter((f) => f.extra) ?? []} />;
  const fileId = target?.file?.id;
  const [decision, setDecision] = useState<Decision>();
  const [blocked, setBlocked] = useState<string>();
  useEffect(() => {
    setDecision(undefined);
    setBlocked(undefined);
    if (!fileId) return;
    let live = true;
    // ponytail: asked once per file and device; a limit that changes while the page is open shows on the next visit.
    // The device id is the one the player keeps, so limits and languages chosen for this device count here too.
    // ponytail: read, never made here; a browser that has not played anything yet has none, and no choices either.
    let deviceId: string | null = null;
    try { deviceId = localStorage.getItem('muse.player.device'); } catch { /* private mode */ }
    browserProfile().then((profile) => api<Decision>('/playback/decision', { json: { fileId, profile, ...(deviceId ? { deviceId } : {}) } }))
      .then((d) => { if (live) setDecision(d); }, (e: Error) => { if (live) setBlocked(e.message); });
    return () => { live = false; };
  }, [fileId]);
  if (!target?.file) return extras;

  const mine = files?.find((f) => f.fileId === fileId);
  // The other files of the same film or episode.
  const others = (files ?? []).filter((f) => f.fileId !== fileId && (target.unit ? f.unitIds.includes(target.unit.id) : true));
  const d = decision;
  // The same test the player makes: refused outright, or it would need converting and nothing can convert it.
  const how = blocked ? { text: 'Cannot play now', why: blocked }
    : !d ? null
    : d.refusal ? { text: 'Cannot play here', why: d.refusal }
    : d.decision !== 'direct play' && !d.convert ? { text: 'Cannot play here', why: d.reasons[0]?.message ?? '' }
    : d.decision === 'direct play' ? { text: 'Plays as it is', why: '' }
    : d.decision === 'transcode' ? { text: `Converted${d.convert?.height ? ` to ${d.convert.height}p` : ''}`, why: d.reasons[0]?.message ?? '' }
    : d.decision === 'transcode audio' ? { text: 'Sound converted, picture as it is', why: d.reasons[0]?.message ?? '' }
    : { text: 'Repackaged, nothing converted', why: d.reasons[0]?.message ?? '' };
  const audio = d ? unique(d.audio.map((a) => `${language(a.language)}${channels(a.channels) ? ` (${channels(a.channels)})` : ''}`)) : [];
  const subs = d ? unique(d.subtitles.map((s) => `${language(s.language)}${s.isForced ? ' (forced)' : s.isHearingImpaired ? ' (for the hard of hearing)' : ''}`)) : [];
  const remaining = target.file.durationMs && target.positionMs > 0 ? Math.max(0, target.file.durationMs - target.positionMs) : null;

  return (
    <>
    <div role="group" aria-label="Before you play">
    <dl className="play-info">
      {(target.unit || target.positionMs > 0 || target.watched) && (
        <div>
          <dt>{target.positionMs > 0 ? 'Resumes' : 'Plays'}</dt>
          <dd>
            {target.unit && `Season ${target.unit.season}, episode ${target.unit.episode}${target.unit.title ? `: ${target.unit.title}` : ''}`}
            {target.unit && (target.positionMs > 0 || target.watched) && ', '}
            {target.positionMs > 0
              ? `from ${clock(target.positionMs)}${remaining != null ? `, ${left(remaining)}` : ''}`
              : target.watched ? 'from the start; you have watched it' : ''}
          </dd>
        </div>
      )}
      {how && (
        <div>
          <dt>On this device</dt>
          <dd>{how.text}{how.why && <small>{how.why}</small>}</dd>
        </div>
      )}
      {mine && versionText(mine.streams) && (
        <div>
          <dt>File</dt>
          <dd>
            {versionText(mine.streams)}
            {others.length > 0 && (
              <small>
                The largest of {others.length + 1} files plays. Also here: {others.map((f) => versionText(f.streams) || 'a file not read yet').join('; ')}.
              </small>
            )}
          </dd>
        </div>
      )}
      {d && !(how && how.text.startsWith('Cannot')) && (
        <>
          <div><dt>Audio</dt><dd>{audio.length ? audio.join(', ') : 'No sound track'}</dd></div>
          <div><dt>Subtitles</dt><dd>{subs.length ? subs.join(', ') : 'None in the file'}</dd></div>
        </>
      )}
    </dl>
    </div>
    {extras}
    </>
  );
}

const EXTRA_KINDS: Record<string, string> = {
  trailer: 'Trailer', featurette: 'Featurette', 'behind-the-scenes': 'Behind the scenes', 'deleted-scene': 'Deleted scene',
  interview: 'Interview', scene: 'Scene', short: 'Short', other: 'Extra',
};
const ORDER = Object.keys(EXTRA_KINDS);

/** The title's own extras (files in its Trailers, Featurettes and similar folders), each played in Muse's player. */
function Extras({ workId, files }: { workId: string; files: FileStreams[] }) {
  if (!files.length) return null;
  const sorted = [...files].sort((a, b) => ORDER.indexOf(a.extra!) - ORDER.indexOf(b.extra!) || (a.name ?? '').localeCompare(b.name ?? ''));
  return (
    <section className="extras" aria-labelledby={`extras-${workId}`}>
      <h2 id={`extras-${workId}`}>Extras</h2>
      <ul>
        {sorted.map((f) => (
          <li key={f.fileId}>
            {/* The player takes an extra's file id where an episode's id goes. */}
            <Link to="/play/$id/$unit" params={{ id: workId, unit: f.fileId }}>{f.name}</Link>
            <span className="muted">{EXTRA_KINDS[f.extra!] ?? 'Extra'}</span>
            <span className="muted extras-length">{f.durationMs ? length(f.durationMs) : ''}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
