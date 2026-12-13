// A person's page: who they are, what they're known for, which of their titles are in the library, and everything else.
import { useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { tmdb, tmdbImg, useCatalog, type Item } from './data.ts';
import { personTitles, type Person } from './credits.ts';
import { statusOf, useLibrary } from './library.ts';
import { PosterCard, Shelf } from './ui.tsx';

const date = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const age = (from: string, to?: string | null) => Math.floor(((to ? new Date(to) : new Date()).getTime() - new Date(from).getTime()) / (365.25 * 86_400_000));

export function PersonPage() {
  const { id } = useParams({ from: '/person/$id' });
  const c = useCatalog();
  const lib = useLibrary();
  const [person, setPerson] = useState<Person | null>();
  const [more, setMore] = useState(false);

  useEffect(() => {
    setPerson(undefined);
    setMore(false);
    if (!/^\d+$/.test(id)) return setPerson(null);
    let live = true;
    tmdb<Person>(`/person/${id}?append_to_response=combined_credits`).then((p) => { if (live) setPerson(p); }).catch(() => { if (live) setPerson(null); });
    return () => { live = false; };
  }, [id]);

  if (person === undefined && (c?.live ?? true)) return <div className="hero hero-loading" aria-busy="true" />;
  if (!person) return <div className="page"><h1 className="page-title">Not found</h1><p className="empty">MUSE couldn’t load this person from TMDB. Check the TMDB key in Settings, or search for them with ⌘K.</p></div>;

  const { knownFor, newest } = personTitles(person);
  const inLibrary: Item[] = newest.map((t) => t.item).filter((i) => statusOf(i, lib) !== 'none');
  const born = person.birthday && `Born ${date(person.birthday)}${person.deathday ? '' : ` (age ${age(person.birthday)})`}${person.place_of_birth ? ` in ${person.place_of_birth}` : ''}`;
  const died = person.deathday && person.birthday && `Died ${date(person.deathday)} (aged ${age(person.birthday, person.deathday)})`;
  const bio = person.biography.trim();
  const long = bio.length > 600;

  return (
    <article className="person-page">
      <header className="person-head">
        <div className="person-photo">
          {person.profile_path
            ? <img src={tmdbImg('h632', person.profile_path)} alt="" />
            : <div className="person-initials" aria-hidden="true">{person.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('')}</div>}
        </div>
        <div className="person-info">
          <h1>{person.name}</h1>
          <ul className="meta">
            {person.known_for_department && <li>{person.known_for_department}</li>}
            <li>{newest.length} {newest.length === 1 ? 'title' : 'titles'}</li>
            {inLibrary.length > 0 && <li>{inLibrary.length} in your library</li>}
          </ul>
          {(born || died) && <p className="muted">{[born, died].filter(Boolean).join('. ')}</p>}
          {bio && (
            <>
              <p className={`person-bio${long && !more ? ' clamped' : ''}`}>{bio}</p>
              {long && <button className="pill pill-glass" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Show less' : 'Read more'}</button>}
            </>
          )}
        </div>
      </header>
      <div className="shelves title-shelves">
        {knownFor.length > 0 && <Shelf title="Known for">{knownFor.map((t) => <PosterCard key={t.item.id} item={t.item} />)}</Shelf>}
        {inLibrary.length > 0 && <Shelf title="In your library">{inLibrary.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>}
      </div>
      {newest.length > 0 && (
        <section className="person-all" aria-labelledby="person-all-title">
          <h2 id="person-all-title">All titles</h2>
          <div className="grid">{newest.map((t) => <PosterCard key={t.item.id} item={t.item} sub={[t.item.year, t.roles.slice(0, 2).join(', ')].filter(Boolean).join(', ')} />)}</div>
        </section>
      )}
    </article>
  );
}
