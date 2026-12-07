import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { attention, downloads, nextUp, STATUS_LABEL, upcoming, works, type Kind, type Status } from './data.ts';
import { Poster } from './poster.tsx';

const byId = (id: string) => works.find((w) => w.id === id)!;
const DAY = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const DATE = new Intl.DateTimeFormat(undefined, { day: 'numeric' });

export function Home() {
  const hero = byId(nextUp.workId);
  const today = new Date();
  const week = Array.from({ length: 7 }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));

  return (
    <div className="home">
      <section className="hero" aria-labelledby="hero-title">
        <Poster work={hero} size="lg" />
        <div className="hero-copy">
          <p className="hero-kicker">Next up</p>
          <h1 id="hero-title">{hero.title}</h1>
          <p className="hero-heading">{nextUp.heading}</p>
          <p className="hero-body">{nextUp.body}</p>
          <div className="actions">
            <button className="btn btn-primary">Search now</button>
            <Link to="/tv" className="btn">Open series</Link>
          </div>
        </div>
      </section>

      <section aria-labelledby="week-title">
        <div className="section-head">
          <h2 id="week-title">This week</h2>
          <Link to="/calendar">Open calendar</Link>
        </div>
        <ol className="week">
          {week.map((d, i) => {
            const items = upcoming.filter((u) => u.day === i);
            return (
              <li key={i} className={i === 0 ? 'day day-today' : 'day'}>
                <span className="day-name">
                  {i === 0 ? 'Today' : DAY.format(d)} <span className="day-date">{DATE.format(d)}</span>
                </span>
                {items.map((u) => (
                  <div key={u.title + u.what} className="day-item">
                    <strong>{u.title}</strong>
                    <span>{u.what}</span>
                    <span className="muted">{u.time}</span>
                  </div>
                ))}
                {!items.length && <span className="day-empty">Nothing due</span>}
              </li>
            );
          })}
        </ol>
      </section>

      <div className="split">
        <section aria-labelledby="dl-title">
          <div className="section-head">
            <h2 id="dl-title">Downloading</h2>
            <Link to="/activity">All activity</Link>
          </div>
          <ul className="downloads">
            {downloads.map((d) => (
              <li key={d.title} className={d.stalled ? 'dl dl-stalled' : 'dl'}>
                <div className="dl-top">
                  <strong>{d.title}</strong>
                  <span className={d.stalled ? 'dl-eta warn' : 'dl-eta'}>{d.eta}</span>
                </div>
                <span className="muted">{d.detail}</span>
                <progress value={d.progress} max={1} aria-label={`${d.title} ${Math.round(d.progress * 100)}% downloaded`} />
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="att-title" className="attention-teaser">
          <div className="section-head">
            <h2 id="att-title">Needs attention</h2>
            <Link to="/attention">Review all</Link>
          </div>
          <ul>
            {attention.slice(0, 3).map((a) => (
              <li key={a.title}>
                <strong>{a.title}</strong>
                <span>{a.problem}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section aria-labelledby="recent-title">
        <div className="section-head">
          <h2 id="recent-title">Recently added</h2>
        </div>
        <div className="row">
          {works.filter((w) => w.status === 'available').slice(0, 7).map((w) => <Poster key={w.id} work={w} />)}
        </div>
      </section>
    </div>
  );
}

const FILTERS: (Status | 'all')[] = ['all', 'available', 'wanted', 'requested', 'problem'];
const LIBRARY_TITLE: Record<Kind, string> = { movie: 'Movies', series: 'TV', album: 'Music' };

export function Library({ kind }: { kind: Kind }) {
  const [filter, setFilter] = useState<Status | 'all'>('all');
  const all = works.filter((w) => w.kind === kind);
  const shown = filter === 'all' ? all : all.filter((w) => w.status === filter);
  return (
    <div className="library">
      <div className="page-head">
        <h1>{LIBRARY_TITLE[kind]}</h1>
        <p className="muted">{all.length} in your library</p>
      </div>
      <div className="chips" role="group" aria-label="Filter by status">
        {FILTERS.map((f) => (
          <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f === 'all' ? 'Everything' : STATUS_LABEL[f]}
          </button>
        ))}
      </div>
      {shown.length ? (
        <div className="grid">{shown.map((w) => <Poster key={w.id} work={w} />)}</div>
      ) : (
        <p className="empty">Nothing here with that status. Pick another filter or choose Everything.</p>
      )}
    </div>
  );
}

export function Attention() {
  return (
    <div className="attention">
      <div className="page-head">
        <h1>Needs attention</h1>
        <p className="muted">Things MUSE couldn’t settle on its own. Your files are never deleted to fix these.</p>
      </div>
      <ul className="issues">
        {attention.map((a) => (
          <li key={a.title}>
            <div>
              <span className="issue-problem">{a.problem}</span>
              <h2>{a.title}</h2>
              <p className="muted">{a.detail}</p>
            </div>
            <div className="actions">
              {a.actions.map((label, i) => (
                <button key={label} className={i === 0 ? 'btn btn-primary' : 'btn'}>{label}</button>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="page-head">
      <h1>{title}</h1>
      <p className="empty">{body}</p>
    </div>
  );
}
