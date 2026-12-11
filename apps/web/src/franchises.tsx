// Movie Franchises / TMDB Collections ("Complete the Series") and First-Run Guided Setup Checklist.
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { tmdbImg } from './data.ts';
import { reloadLibrary, toast } from './library.ts';
import { LogoMark } from './logo.tsx';

type FranchisePart = {
  tmdbId: number;
  title: string;
  year: number | null;
  releaseDate: string | null;
  posterPath: string | null;
  inLibrary: boolean;
  workId: string | null;
  status: 'available' | 'wanted' | 'skipped' | 'missing';
  resolution: string | null;
};

type FranchiseSummary = {
  id: number;
  name: string;
  posterPath: string | null;
  backdropPath: string | null;
  monitored: boolean;
  ownedCount: number;
  inLibraryCount: number;
  totalCount: number;
  missingCount: number;
  parts: FranchisePart[];
};

export function FranchisesView() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const canRequest = admin || canDo(me, 'request');
  const { data, reload } = useApi<FranchiseSummary[]>('/franchises', ['activity']);
  const [filter, setFilter] = useState<'all' | 'incomplete' | 'complete'>('all');
  const [busyId, setBusyId] = useState<number | null>(null);

  const requestMissing = async (f: FranchiseSummary) => {
    setBusyId(f.id);
    try {
      const r = await api<{ requested: number; skipped: number }>(`/franchises/${f.id}/request-missing`, {
        method: 'POST',
        json: { parts: f.parts.filter((p) => !p.inLibrary).map((p) => ({ tmdbId: p.tmdbId, title: p.title, year: p.year, posterPath: p.posterPath })) },
      });
      toast(r.requested ? `Requested ${r.requested} missing ${r.requested === 1 ? 'movie' : 'movies'} from ${f.name}.` : `All missing movies from ${f.name} are already requested.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const toggleMonitor = async (f: FranchiseSummary, addMissing: boolean) => {
    setBusyId(f.id);
    try {
      const r = await api<{ added: number; monitored: boolean }>(`/franchises/${f.id}/monitor`, {
        method: 'POST',
        json: { monitored: addMissing ? true : !f.monitored, addMissing, name: f.name },
      });
      toast(
        addMissing
          ? (r.added ? `Added ${r.added} missing ${r.added === 1 ? 'movie' : 'movies'} from ${f.name} and started searching.` : `${f.name} is now monitored.`)
          : (r.monitored ? `Monitoring ${f.name}.` : `Stopped monitoring ${f.name}.`),
      );
      reload();
      if (r.added) void reloadLibrary();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  if (!data) return <p className="empty">Loading franchises…</p>;
  const shown = data.filter((f) => filter === 'all' || (filter === 'incomplete' ? f.missingCount > 0 : f.missingCount === 0));
  const incompleteCount = data.filter((f) => f.missingCount > 0).length;

  return (
    <section aria-label="Movie franchises">
      <div className="toolbar" style={{ marginBottom: '1rem' }}>
        <div className="chips" role="group" aria-label="Filter franchises">
          <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All ({data.length})</button>
          <button aria-pressed={filter === 'incomplete'} onClick={() => setFilter('incomplete')}>Missing sequels ({incompleteCount})</button>
          <button aria-pressed={filter === 'complete'} onClick={() => setFilter('complete')}>Complete ({data.length - incompleteCount})</button>
        </div>
      </div>

      {!shown.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">{data.length ? 'No franchises match this filter.' : 'No movie franchises detected yet. Add movies with TMDB metadata and Muse 360 will group sequels automatically.'}</p>
        </div>
      ) : (
        <ul className="rows">
          {shown.map((f) => {
            const pct = f.totalCount ? Math.round((f.inLibraryCount / f.totalCount) * 100) : 0;
            return (
              <li key={f.id} className="row" style={{ alignItems: 'flex-start', paddingBlock: '0.9rem' }}>
                {f.posterPath
                  ? <img className="row-poster" src={tmdbImg('w154', f.posterPath)} alt="" loading="lazy" />
                  : <span className="row-poster" aria-hidden="true" />}
                <div className="row-main">
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <span className="row-title">{f.name}</span>
                    <small className={f.missingCount === 0 ? 's-available' : 's-wanted'}>
                      {f.inLibraryCount} of {f.totalCount} in library{f.missingCount > 0 ? ` · ${f.missingCount} missing` : ' · Complete'}
                    </small>
                  </div>
                  <div className="meter" style={{ margin: '0.35rem 0 0.55rem' }} role="progressbar" aria-label={`${f.name} completion`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <div className="chips" style={{ gap: '0.35rem' }}>
                    {f.parts.map((p) => (
                      <Link
                        key={p.tmdbId}
                        to={p.workId ? '/work/$id' : '/title/$id'}
                        params={{ id: p.workId ?? `movie-${p.tmdbId}` }}
                        className="chip"
                        style={{
                          textDecoration: 'none',
                          opacity: p.inLibrary ? 1 : 0.72,
                          borderColor: p.status === 'available' ? 'var(--available)' : p.inLibrary ? 'var(--wanted)' : undefined,
                        }}
                      >
                        {p.title}{p.year ? ` (${p.year})` : ''}
                        {p.status === 'available' ? ' ✓' : p.inLibrary ? ' · wanted' : ' · missing'}
                      </Link>
                    ))}
                  </div>
                </div>
                {canRequest && (
                  <div className="row-actions" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: '0.35rem' }}>
                    {f.missingCount > 0 && (
                      <button
                        className="pill pill-white pill-sm"
                        disabled={busyId === f.id}
                        onClick={() => void (admin ? toggleMonitor(f, true) : requestMissing(f))}
                      >
                        {busyId === f.id ? 'Working…' : admin ? `Add ${f.missingCount} missing` : `Request ${f.missingCount} missing`}
                      </button>
                    )}
                    {admin && (
                      <button
                        className="pill pill-glass pill-sm"
                        disabled={busyId === f.id}
                        onClick={() => void toggleMonitor(f, false)}
                      >
                        {f.monitored ? 'Monitoring ✓' : 'Monitor franchise'}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

type OnboardingStep = { id: string; title: string; detail: string; done: boolean; to: string; optional?: boolean };
type OnboardingState = {
  dismissed: boolean;
  complete: boolean;
  doneCount: number;
  totalRequired: number;
  steps: OnboardingStep[];
  wizard?: { status: 'in_progress' | 'completed' | 'skipped'; step?: string } | null;
};

export function SetupChecklist() {
  const admin = canDo(useMe(), 'admin');
  const { data, reload } = useApi<OnboardingState>(admin ? '/system/onboarding' : null);
  const [hiding, setHiding] = useState(false);

  if (!admin || !data || data.dismissed || data.complete) return null;

  const dismiss = async () => {
    setHiding(true);
    try {
      await api('/system/onboarding/dismiss', { method: 'POST', json: { dismissed: true } });
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setHiding(false);
    }
  };

  const pct = data.totalRequired ? Math.round((data.doneCount / data.totalRequired) * 100) : 0;

  return (
    <section className="panel" aria-labelledby="setup-checklist-title" style={{ margin: '0 auto 1.5rem', maxWidth: 'var(--max-w, 1280px)' }}>
      <div className="toolbar" style={{ marginBottom: '0.6rem' }}>
        <div>
          <span className="section-kicker">Getting started</span>
          <h2 id="setup-checklist-title" style={{ margin: '0.15rem 0 0' }}>Set up Muse 360 ({data.doneCount} of {data.totalRequired} ready)</h2>
        </div>
        <div className="toolbar">
          <Link className="pill pill-brand pill-sm" to="/setup">
            {data.wizard?.status === 'in_progress'
              ? 'Continue setup wizard'
              : data.wizard?.status === 'skipped'
                ? 'Resume setup wizard'
                : 'Open setup wizard'}
          </Link>
          <button className="pill pill-glass pill-sm" disabled={hiding} onClick={() => void dismiss()}>Dismiss</button>
        </div>
      </div>
      <div className="meter" style={{ marginBottom: '0.85rem' }} role="progressbar" aria-label="Setup progress" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <ul className="rows">
        {data.steps.map((s) => (
          <li key={s.id} className="row">
            <div className="row-main">
              <span className="row-title" style={{ opacity: s.done ? 0.65 : 1 }}>
                {s.done ? '✓ ' : ''}{s.title}{s.optional ? <small className="muted"> (optional)</small> : null}
              </span>
              <small className="muted row-sub">{s.detail}</small>
            </div>
            {!s.done && (
              <a className="pill pill-glass pill-sm" href={`#${s.to}`}>Set up</a>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
