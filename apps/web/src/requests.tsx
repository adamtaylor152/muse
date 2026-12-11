// Requests from the household (approve / decline) and reported problems with files.
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { ago, api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { toast } from './library.ts';
import { LogoMark } from './logo.tsx';
import { img, tmdbImg } from './data.ts';
import { IssueAutoFixBar } from './autonomy-ops-panels.tsx';
import { HouseholdActivityPanel } from './movies-tv-power.tsx';


type RequestRow = {
  id: string; status: 'pending' | 'approved' | 'imported' | 'declined' | 'available'; seasons: number[]; episodes?: Record<string, number[]>; is4k: boolean; note: string | null;
  createdAt: string; workId: string; title: string; year: number | null; kind: string; posterPath: string | null; artistName?: string | null;
  userId?: string | null; username: string | null; decidedBy: string | null; playUrl?: string; playServer?: string; playKind?: string;
  voteCount?: number; votedByMe?: boolean; voters?: string[]; autoApproveVotes?: number;
};

type QuotaRes = {
  movie?: { left: number; limit: number; days: number };
  tv?: { left: number; limit: number; days: number };
  autoApproveVotes?: number;
};

function formatRequestScope(r: RequestRow): string | null {
  const epEntries = Object.entries(r.episodes ?? {}).filter(([, eps]) => Array.isArray(eps) && eps.length > 0);
  if (epEntries.length) {
    return epEntries.map(([s, eps]) => `S${s} ${eps.map((e) => `E${e}`).join(', ')}`).join(' · ');
  }
  if (r.seasons.length) return `Seasons ${r.seasons.join(', ')}`;
  if (r.kind === 'track') return r.artistName ? `Song · ${r.artistName}` : 'Song';
  if (r.kind === 'album') return r.artistName ? `Album · ${r.artistName}` : 'Album';
  if (r.kind === 'artist') return 'Artist';
  return null;
}

const posterFor = (p: string | null) => (!p ? null : /^https?:\/\//.test(p) ? img(p) : tmdbImg('w154', p));
const REQ_LABEL: Record<RequestRow['status'], string> = {
  pending: 'Waiting for approval',
  approved: 'Approved, downloading',
  imported: 'Imported, scanning on media server…',
  declined: 'Declined',
  available: 'Ready to watch',
};

export function Requests() {
  const me = useMe();
  const manager = canDo(me, 'manage_requests');
  const [tab, setTab] = useState<'requests' | 'issues'>('requests');
  const [filter, setFilter] = useState<'all' | 'pending' | 'mine'>('pending');
  const requestsPath = filter === 'pending' ? '/requests?status=pending' : filter === 'mine' ? '/requests?mine=true' : '/requests';
  const { data, reload } = useApi<RequestRow[]>(requestsPath, ['activity']);
  const { data: quota, reload: reloadQuota } = useApi<QuotaRes>(me ? '/me/quota' : null, ['activity']);
  const [votingIds, setVotingIds] = useState<ReadonlySet<string>>(() => new Set());
  const votingIdsRef = useRef<Set<string>>(new Set());
  const decide = async (r: RequestRow, action: 'approve' | 'decline') => {
    const note = action === 'decline' ? prompt(`Tell ${r.username ?? 'them'} why (optional)`) ?? undefined : undefined;
    try {
      await api(`/requests/${r.id}/${action}`, { json: { note } });
      toast(action === 'approve' ? `Approved ${r.title}. Muse 360 is searching for it.` : `Declined ${r.title}.`);
      reload();
      reloadQuota();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const vote = async (r: RequestRow) => {
    if (votingIdsRef.current.has(r.id)) return;
    votingIdsRef.current.add(r.id);
    setVotingIds(new Set(votingIdsRef.current));
    try {
      const res = await api<{ voted: boolean; voteCount: number; autoApproved: boolean }>(`/requests/${r.id}/vote`, { method: 'POST' });
      if (res.autoApproved) {
        toast(`${r.title} reached ${res.voteCount} votes and was approved automatically!`);
      } else {
        toast(res.voted ? `Upvoted ${r.title} (${res.voteCount} ${res.voteCount === 1 ? 'vote' : 'votes'}).` : `Removed your vote on ${r.title}.`);
      }
      await reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      votingIdsRef.current.delete(r.id);
      setVotingIds(new Set(votingIdsRef.current));
    }
  };
  const cancel = async (r: RequestRow) => {
    try { await api(`/requests/${r.id}`, { method: 'DELETE' }); reload(); reloadQuota(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="page">
      <div className="page-head">
        <div className="page-title-block">
          <span className="page-kicker">Household · Requests</span>
          <h1 className="page-title">Requests</h1>
        </div>
        <div className="chips" role="tablist">
          <button role="tab" aria-selected={tab === 'requests'} aria-pressed={tab === 'requests'} onClick={() => setTab('requests')}>Requests</button>
          <button role="tab" aria-selected={tab === 'issues'} aria-pressed={tab === 'issues'} onClick={() => setTab('issues')}>Problems reported</button>
        </div>
      </div>
      {tab === 'issues' ? <Issues /> : (
        <>
          <p className="lede">{manager ? 'Titles your household asked for. Approving one adds it to the library and starts the search.' : 'Titles your household asked for. Click +1 on a pending request to upvote it instead of requesting a duplicate.'}</p>
          {(quota?.movie || quota?.tv || (quota?.autoApproveVotes ?? 0) > 0) && (
            <div className="quota-strip">
              {quota?.movie && (
                <div className="quota-pill">
                  <strong>Movies quota</strong>
                  <span className={quota.movie.left === 0 ? 's-problem' : 's-available'}>
                    {quota.movie.left} of {quota.movie.limit} left ({quota.movie.days}d)
                  </span>
                </div>
              )}
              {quota?.tv && (
                <div className="quota-pill">
                  <strong>TV quota</strong>
                  <span className={quota.tv.left === 0 ? 's-problem' : 's-available'}>
                    {quota.tv.left} of {quota.tv.limit} left ({quota.tv.days}d)
                  </span>
                </div>
              )}
              {(quota?.autoApproveVotes ?? 0) > 0 && (
                <div className="quota-pill">
                  <strong>Household voting</strong>
                  <span className="muted">Auto-approves at {quota!.autoApproveVotes} votes</span>
                </div>
              )}
            </div>
          )}
          <div className="chips" role="group" aria-label="Show">
            <button aria-pressed={filter === 'pending'} onClick={() => setFilter('pending')}>Waiting</button>
            {me && <button aria-pressed={filter === 'mine'} onClick={() => setFilter('mine')}>Mine</button>}
            <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All</button>
          </div>
          {!data ? <p className="empty">Loading…</p> : !data.length ? (
            <div className="empty-card">
              <LogoMark size={28} />
              <p className="empty">
                {filter === 'pending'
                  ? 'Nothing waiting for approval.'
                  : filter === 'mine'
                    ? 'You haven’t requested any titles yet. Ask for a title from its page.'
                    : 'No requests yet. Ask for a title from its page.'}
              </p>
            </div>
          ) : (
            <ul className="rows">
              {data.map((r) => (
                <li key={r.id} className="row">
                  {posterFor(r.posterPath) ? <img className="row-poster" src={posterFor(r.posterPath)!} alt="" loading="lazy" /> : <span className="row-poster" />}
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: r.workId }} className="row-title">{r.title}{r.year ? ` (${r.year})` : ''}</Link>
                    <small className="muted row-sub">
                      {[r.username && `Asked by ${r.username}`, ago(r.createdAt), formatRequestScope(r), r.is4k ? '4K' : null].filter(Boolean).join(', ')}
                    </small>
                    {r.note && <small className="muted">“{r.note}”</small>}
                    {r.status === 'pending' && r.voters && r.voters.length > 0 && (
                      <small className="muted">Upvoted by {r.voters.join(', ')}</small>
                    )}
                    <small className={`s-${r.status === 'available' ? 'available' : r.status === 'declined' ? 'problem' : r.status === 'pending' ? 'pending' : 'wanted'}`}>{REQ_LABEL[r.status]}</small>
                  </div>
                  <div className="row-actions">
                    {r.status === 'pending' && me && (
                      <button
                        type="button"
                        className={r.votedByMe ? 'pill pill-brand' : 'pill pill-glass'}
                        aria-pressed={Boolean(r.votedByMe)}
                        aria-label={r.votedByMe
                          ? `Remove your vote for ${r.title} (${r.voteCount ?? 0} ${(r.voteCount ?? 0) === 1 ? 'vote' : 'votes'})`
                          : `Upvote ${r.title} (${r.voteCount ?? 0} ${(r.voteCount ?? 0) === 1 ? 'vote' : 'votes'})`}
                        disabled={votingIds.has(r.id)}
                        title={r.votedByMe
                          ? `Remove your vote${r.voters?.length ? ` · Voters: ${r.voters.join(', ')}` : ''}`
                          : r.voters?.length ? `Upvote this request · Voters: ${r.voters.join(', ')}` : 'Upvote this request'}
                        onClick={() => void vote(r)}
                      >
                        +1 ({r.voteCount ?? 0}{(r.autoApproveVotes ?? 0) > 0 ? `/${r.autoApproveVotes}` : ''})
                      </button>
                    )}
                    {r.status === 'available' && r.playUrl && (
                      <a className="pill pill-brand" href={r.playUrl} target="_blank" rel="noreferrer">
                        Play on {r.playKind === 'plex' ? 'Plex' : r.playKind === 'jellyfin' ? 'Jellyfin' : r.playServer ?? 'media server'}
                      </a>
                    )}
                    {manager && r.status === 'pending' && <>
                      <button className="pill pill-white" onClick={() => decide(r, 'approve')}>Approve</button>
                      <button className="pill pill-glass" onClick={() => decide(r, 'decline')}>Decline</button>
                    </>}
                    {!manager && r.status === 'pending' && Boolean(me?.id && r.userId === me.id) && <button className="pill pill-glass" onClick={() => cancel(r)}>Cancel request</button>}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <HouseholdActivityPanel />
        </>
      )}
    </div>
  );
}

type IssueRow = { id: string; kind: string; message: string; status: 'open' | 'resolved'; createdAt: string; workId: string; title: string; username: string | null; releaseTitle: string | null; comments: number };
const ISSUE_KIND: Record<string, string> = { video: 'Picture problem', audio: 'Sound problem', subtitles: 'Subtitles', wrong: 'Wrong title', other: 'Other' };

function Issues() {
  const me = useMe();
  const manager = canDo(me, 'manage_issues');
  const { data, reload } = useApi<IssueRow[]>('/issues', ['activity']);
  const [open, setOpen] = useState<string>();
  const act = async (i: IssueRow, what: 'resolve' | 'replace') => {
    if (what === 'replace' && !confirm(`Replace the file for ${i.title}? The current file moves to the recycle folder and Muse 360 downloads a different release.`)) return;
    try {
      await api(`/issues/${i.id}/${what}`, { method: 'POST' });
      toast(what === 'replace' ? `Looking for a different release of ${i.title}.` : 'Marked as fixed.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  if (!data) return <p className="empty">Loading…</p>;
  if (!data.length) return (
    <div className="empty-card">
      <LogoMark size={28} />
      <p className="empty">No problems reported. Anyone can report a bad file from its title page.</p>
    </div>
  );
  return (
    <ul className="rows">
      {data.map((i) => (
        <li key={i.id} className="row row-wrap">
          <div className="row-main">
            <Link to="/work/$id" params={{ id: i.workId }} className="row-title">{i.title}</Link>
            <small className="muted row-sub">{[ISSUE_KIND[i.kind] ?? i.kind, i.username && `reported by ${i.username}`, ago(i.createdAt)].filter(Boolean).join(', ')}</small>
            <p>{i.message}</p>
            {i.releaseTitle && <small className="muted">File: {i.releaseTitle}</small>}
            <button className="link-btn" onClick={() => setOpen(open === i.id ? undefined : i.id)}>{open === i.id ? 'Hide replies' : `Replies (${i.comments})`}</button>
            {open === i.id && <Comments id={i.id} />}
          </div>
          <div className="row-actions" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {i.status === 'resolved' ? <span className="s-available">Fixed</span> : manager && <>
              <IssueAutoFixBar issueId={i.id} onFixed={reload} />
              <button className="pill pill-glass" onClick={() => act(i, 'resolve')}>Mark fixed</button>
            </>}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Comments({ id }: { id: string }) {
  const { data, reload } = useApi<{ id: string; message: string; username: string | null; createdAt: string }[]>(`/issues/${id}/comments`);
  const [text, setText] = useState('');
  const send = async () => {
    if (!text.trim()) return;
    await api(`/issues/${id}/comments`, { json: { message: text } }).catch((e: Error) => toast(e.message));
    setText('');
    reload();
  };
  return (
    <div className="comments">
      {data?.map((c) => <p key={c.id}><strong>{c.username ?? 'Someone'}</strong> <span className="muted">{ago(c.createdAt)}</span><br />{c.message}</p>)}
      <div className="inline-form">
        <input aria-label="Reply" placeholder="Write a reply" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} />
        <button className="pill pill-glass" onClick={send}>Reply</button>
      </div>
    </div>
  );
}

/** Report a problem with a title's file (any signed-in user). */
export function ReportProblem({ workId, title, defaultKind = 'video' }: { workId: string; title: string; defaultKind?: string }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState(defaultKind);
  const [message, setMessage] = useState('');
  const send = async () => {
    try {
      await api('/issues', { json: { workId, kind, message: message || ISSUE_KIND[kind] } });
      toast(`Thanks. The problem with ${title} was reported.`);
      setOpen(false);
      setMessage('');
    } catch (e) {
      toast((e as Error).message);
    }
  };
  if (!open) return <button className="pill pill-glass" onClick={() => setOpen(true)}>Report a problem</button>;
  return (
    <div className="report">
      <select aria-label="What’s wrong" value={kind} onChange={(e) => setKind(e.target.value)}>
        {Object.entries(ISSUE_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <input aria-label="Details" placeholder="What did you notice?" value={message} onChange={(e) => setMessage(e.target.value)} />
      <button className="pill pill-white" onClick={send}>Send</button>
      <button className="pill pill-glass" onClick={() => setOpen(false)}>Cancel</button>
    </div>
  );
}
