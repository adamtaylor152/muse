// Movie night: tap who's watching, pick a mood, and a poster reel lands on something everyone can watch.
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, useApi } from './api.ts';
import { useMe } from './auth.tsx';
import { tmdbImg } from './data.ts';
import { Face } from './history.tsx';
import { toast } from './library.ts';

type Candidate = {
  workId: string;
  kind: 'movie' | 'series';
  title: string;
  year: number | null;
  genres: string[];
  certification: string | null;
  runtime: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  rating: number | null;
  overview: string | null;
  playUrl: string | null;
};

type PickRes = { effectiveRatingCap: string | null; totalEligible: number; candidates: Candidate[] };

type Ballot = {
  id: string;
  candidates: { workId: string; title: string; year: number | null; posterPath?: string | null }[];
  votes: Record<string, string>;
  winnerWorkId: string | null;
  createdAt: string;
};

/** Moods are plain-language stand-ins for library genres (movie and TV genre names both listed). */
const MOODS: { label: string; genres: string[] }[] = [
  { label: 'Anything', genres: [] },
  { label: 'Make us laugh', genres: ['comedy'] },
  { label: 'Adventure', genres: ['action', 'adventure', 'action & adventure'] },
  { label: 'Animated', genres: ['animation'] },
  { label: 'Family favourites', genres: ['family', 'kids'] },
  { label: 'Other worlds', genres: ['science fiction', 'fantasy', 'sci-fi & fantasy'] },
  { label: 'Mystery', genres: ['mystery', 'thriller', 'crime'] },
  { label: 'Spooky', genres: ['horror'] },
  { label: 'Heartfelt', genres: ['romance', 'drama'] },
];

const LENGTHS: { label: string; max: number | null }[] = [
  { label: 'Any length', max: null },
  { label: 'Under 1½ hours', max: 90 },
  { label: 'Under 2 hours', max: 120 },
];

const BALLOT_FRESH_MS = 12 * 60 * 60 * 1000;

const runtimeLabel = (min: number) => (min >= 60 ? `${Math.floor(min / 60)}h ${min % 60 ? `${min % 60}m` : ''}`.trim() : `${min}m`);

function Poster({ title, path, size = 'w342' }: { title: string; path: string | null | undefined; size?: string }) {
  return path
    ? <img className="art" src={tmdbImg(size, path)} alt="" decoding="async" />
    : <div className="art art-fallback art-poster"><span>{title}</span></div>;
}

export function MovieNightPage() {
  const me = useMe();
  const { data: people } = useApi<{ users: { id: string; username: string; avatar: string | null; ratingCap: string | null }[] }>('/movie-night/participants');
  const { data: ballots, reload: reloadBallots } = useApi<{ sessions: Ballot[] }>('/movie-night/sessions', ['activity']);

  const [who, setWho] = useState<string[]>([]);
  const [mood, setMood] = useState(0);
  const [length, setLength] = useState(0);
  const [kind, setKind] = useState<'movie' | 'series'>('movie');
  const [skipSeen, setSkipSeen] = useState(true);

  const [result, setResult] = useState<PickRes | null>(null);
  const [idx, setIdx] = useState(0);
  const [passed, setPassed] = useState<string[]>([]);
  const [spin, setSpin] = useState(0); // bumps on every fresh deal, so the reel replays
  const [busy, setBusy] = useState(false);
  const stage = useRef<HTMLElement>(null);

  // The person holding the remote is watching unless they say otherwise.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !people || !me) return;
    seeded.current = true;
    if (people.users.some((u) => u.id === me.id)) setWho([me.id]);
  }, [people, me]);

  const deal = async (exclude: string[] = []) => {
    setBusy(true);
    try {
      const max = LENGTHS[length]!.max;
      const res = await api<PickRes>('/movie-night/pick', {
        method: 'POST',
        json: {
          userIds: who,
          kind,
          unwatchedByAll: skipSeen,
          genres: MOODS[mood]!.genres,
          excludeWorkIds: exclude.slice(-200),
          limit: 8,
          seed: Math.floor(Math.random() * 1_000_000),
          ...(max ? { maxRuntimeMinutes: max } : {}),
        },
      });
      setResult(res);
      setIdx(0);
      setPassed(exclude);
      setSpin((n) => n + 1);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Once the reel has spun, changing who/mood/length re-deals straight away: no second button press.
  const started = spin > 0;
  useEffect(() => {
    if (started) void deal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [who, mood, length, kind, skipSeen]);

  useEffect(() => {
    if (spin === 1) stage.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [spin]);

  const candidates = result?.candidates ?? [];
  const pick = candidates[idx] ?? null;
  const noun = kind === 'movie' ? 'movie' : 'show';

  const notThisOne = () => {
    if (idx + 1 < candidates.length) setIdx(idx + 1);
    else void deal([...passed, ...candidates.map((c) => c.workId)]);
  };

  const startVote = async () => {
    const shortlist = [pick!, ...candidates.filter((c) => c !== pick)].slice(0, 5);
    setBusy(true);
    try {
      await api('/movie-night/sessions', {
        method: 'POST',
        json: { title: `Movie night (${new Date().toLocaleDateString()})`, participantIds: who, candidateWorkIds: shortlist.map((c) => c.workId) },
      });
      reloadBallots();
      toast('Vote started. Everyone can tap a poster from their own device.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const vote = async (ballotId: string, workId: string) => {
    try {
      await api(`/movie-night/sessions/${ballotId}/vote`, { method: 'POST', json: { workId } });
      reloadBallots();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const ballot = ballots?.sessions.find((s) => Date.now() - Date.parse(s.createdAt) < BALLOT_FRESH_MS) ?? null;

  return (
    <div className="page mn">
      <div className="page-title-block">
        <h1 className="page-title">Movie night</h1>
        <p className="lede">Choose who is watching and what you are in the mood for. Muse 360 picks a film from the library that everyone there can watch.</p>
      </div>

      <section className="mn-setup" aria-label="Tonight">
        {people && people.users.length > 1 && (
          <div className="mn-ask">
            <h2>Who’s watching?</h2>
            <div className="mn-faces">
              {people.users.map((u) => {
                const on = who.includes(u.id);
                return (
                  <button key={u.id} type="button" className="mn-face" aria-pressed={on} onClick={() => setWho((p) => (on ? p.filter((x) => x !== u.id) : [...p, u.id]))}>
                    <Face name={u.username} avatar={u.avatar} size={60} />
                    <span className="mn-face-name">{u.username}</span>
                    {u.ratingCap && <span className="mn-face-cap">up to {u.ratingCap}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="mn-ask">
          <h2>In the mood for</h2>
          <div className="chips">
            {MOODS.map((m, i) => (
              <button key={m.label} type="button" aria-pressed={mood === i} onClick={() => setMood(i)}>{m.label}</button>
            ))}
          </div>
        </div>

        <div className="mn-ask">
          <h2>Time we’ve got</h2>
          <div className="chips">
            {LENGTHS.map((l, i) => (
              <button key={l.label} type="button" aria-pressed={length === i} onClick={() => setLength(i)}>{l.label}</button>
            ))}
            <span className="mn-chip-gap" aria-hidden="true" />
            <button type="button" aria-pressed={kind === 'series'} onClick={() => setKind(kind === 'movie' ? 'series' : 'movie')}>Shows instead of movies</button>
            <button type="button" aria-pressed={skipSeen} onClick={() => setSkipSeen(!skipSeen)}>Skip what we’ve seen</button>
          </div>
        </div>

        {!started && (
          <button type="button" className="pill pill-brand pill-lg mn-go" disabled={busy} onClick={() => void deal()}>
            {busy ? 'Rolling…' : `Pick our ${noun}`}
          </button>
        )}
      </section>

      {started && result && (
        <section ref={stage} className="mn-stage" data-reveal={idx === 0 ? 'spin' : 'swap'} aria-live="polite" aria-busy={busy}>
          {pick?.backdropPath && <img key={pick.workId} className="mn-backdrop" src={tmdbImg('w1280', pick.backdropPath)} alt="" />}

          {!pick ? (
            <div className="mn-none">
              <h2>{passed.length ? `That’s every ${noun} that fits tonight` : `No ${noun} fits that combination`}</h2>
              <p className="muted">
                {passed.length ? 'You’ve passed on all of them. Go round again, or change the mood.' : 'Try another mood or a longer running time.'}
              </p>
              <div className="mn-actions">
                {passed.length > 0 && <button type="button" className="pill pill-white" disabled={busy} onClick={() => void deal()}>Go round again</button>}
                {skipSeen && <button type="button" className="pill pill-glass" onClick={() => setSkipSeen(false)}>Include ones we’ve seen</button>}
              </div>
            </div>
          ) : (
            <>
              <div className="mn-reel">
                {idx === 0 ? (
                  <div key={spin} className="mn-reel-strip" style={{ '--n': candidates.length } as CSSProperties}>
                    {[...candidates].reverse().map((c) => (
                      <div key={c.workId} className="mn-reel-cell"><Poster title={c.title} path={c.posterPath} /></div>
                    ))}
                  </div>
                ) : (
                  <div key={pick.workId} className="mn-reel-cell mn-swap"><Poster title={pick.title} path={pick.posterPath} /></div>
                )}
              </div>

              <div key={`${spin}-${pick.workId}`} className="mn-pick">
                <p className="mn-tonight">Tonight’s {noun}</p>
                <h2 className="mn-title">{pick.title}</h2>
                <p className="mn-facts">
                  {pick.year && <span>{pick.year}</span>}
                  {pick.certification && <span className="mn-cert">{pick.certification}</span>}
                  {pick.runtime ? <span>{runtimeLabel(pick.runtime)}</span> : null}
                  {pick.rating ? <span>★ {pick.rating}</span> : null}
                  {pick.genres.length > 0 && <span>{pick.genres.slice(0, 3).join(', ')}</span>}
                </p>
                {pick.overview && <p className="mn-overview">{pick.overview}</p>}
                <div className="mn-actions">
                  {pick.playUrl
                    ? <a className="pill pill-white pill-lg" href={pick.playUrl} target="_blank" rel="noreferrer">Play now</a>
                    : <Link className="pill pill-white pill-lg" to="/work/$id" params={{ id: pick.workId }}>Open it</Link>}
                  <button type="button" className="pill pill-glass pill-lg" disabled={busy} onClick={notThisOne}>Not this one</button>
                  {pick.playUrl && <Link className="pill pill-glass" to="/work/$id" params={{ id: pick.workId }}>Details</Link>}
                </div>
                <p className="mn-fine muted">
                  {result.totalEligible} {result.totalEligible === 1 ? `${noun} fits` : `${noun}s fit`} tonight
                  {result.effectiveRatingCap ? `, kept to ${result.effectiveRatingCap} and under for everyone watching` : ''}.
                </p>
              </div>
            </>
          )}
        </section>
      )}

      {started && candidates.length > 1 && pick && (
        <section className="mn-others">
          <div className="mn-others-head">
            <h2>Or one of these</h2>
            <button type="button" className="pill pill-glass" disabled={busy} onClick={() => void startVote()}>Can’t agree? Put it to a vote</button>
          </div>
          <div className="mn-strip">
            {candidates.map((c, i) => c !== pick && (
              <button key={c.workId} type="button" className="card poster-card" onClick={() => { setIdx(i); stage.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }}>
                <div className="card-frame"><Poster title={c.title} path={c.posterPath} /></div>
                <span className="card-title">{c.title}</span>
                <span className="card-sub">{[c.certification, c.runtime && runtimeLabel(c.runtime)].filter(Boolean).join(' · ')}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {ballot && <BallotBox ballot={ballot} myId={me?.id} onVote={(workId) => void vote(ballot.id, workId)} />}
    </div>
  );
}

function BallotBox({ ballot, myId, onVote }: { ballot: Ballot; myId: string | undefined; onVote: (workId: string) => void }) {
  const counts = new Map<string, number>();
  for (const workId of Object.values(ballot.votes ?? {})) counts.set(workId, (counts.get(workId) ?? 0) + 1);
  const total = Object.keys(ballot.votes ?? {}).length;
  const mine = myId ? ballot.votes?.[myId] : undefined;

  return (
    <section className="mn-vote">
      <div className="mn-ask">
        <h2>Tonight’s vote</h2>
        <p className="muted">Tap a poster to vote from your own device. You can change your mind; the count updates for everyone.</p>
      </div>
      <div className="mn-strip">
        {ballot.candidates.map((c) => {
          const n = counts.get(c.workId) ?? 0;
          const leading = n > 0 && ballot.winnerWorkId === c.workId;
          return (
            <button key={c.workId} type="button" className="card poster-card mn-ballot-card" aria-pressed={mine === c.workId} data-leading={leading || undefined} onClick={() => onVote(c.workId)}>
              <div className="card-frame">
                <Poster title={c.title} path={c.posterPath} />
                {leading && <span className="mn-lead">In the lead</span>}
              </div>
              <span className="card-title">{c.title}</span>
              <span className="mn-tally" aria-label={`${n} of ${total} votes`}>
                <span className="mn-tally-bar"><span style={{ width: total ? `${(n / total) * 100}%` : 0 }} /></span>
                {n} {n === 1 ? 'vote' : 'votes'}{mine === c.workId ? ', yours' : ''}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
