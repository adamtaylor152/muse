import type { CSSProperties } from 'react';
import { STATUS_LABEL, type Work } from './data.ts';

// Typographic poster, generated from the title when no licensed artwork exists.
// The hue is derived from the title so a work always gets the same poster.
function hue(title: string): number {
  let h = 2166136261; // FNV-1a, then golden-angle spread so neighbours differ visibly
  for (const ch of title) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
  return Math.round(((h >>> 0) % 997) * 137.508) % 360;
}

const KIND_LABEL = { movie: 'Film', series: 'Series', album: 'Album' } as const;

export function Poster({ work, size = 'md' }: { work: Work; size?: 'md' | 'lg' }) {
  const h = hue(work.title);
  const long = work.title.length > 14;
  return (
    <figure className={`poster poster-${size} poster-${work.kind}`} style={{ '--h': h } as CSSProperties}>
      <div className="poster-art" aria-hidden="true">
        <span className={`poster-title${long ? ' poster-title-long' : ''}`}>{work.title}</span>
        <span className="poster-meta">
          {KIND_LABEL[work.kind]} {work.year}
        </span>
      </div>
      <figcaption className="poster-caption">
        <span className="poster-name">{work.title}</span>
        <span className={`status status-${work.status}`}>{STATUS_LABEL[work.status]}</span>
      </figcaption>
    </figure>
  );
}
