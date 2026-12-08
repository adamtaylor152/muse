// Small badges for where a rating comes from, drawn here (not the sites' own logo files): a wordmark chip for TMDB and
// IMDb, a tomato or a splat for Rotten Tomatoes (fresh from 60%), and Metacritic's score box coloured by score.
import type { Score } from './title-facts.ts';

const Chip = ({ text, bg, fg, wide = 38 }: { text: string; bg: string; fg: string; wide?: number }) => (
  <svg className="rating-icon" width={wide} height={18} viewBox={`0 0 ${wide} 18`} aria-hidden="true">
    <rect width={wide} height={18} rx={4} fill={bg} />
    <text x={wide / 2} y={13} textAnchor="middle" fontSize={11} fontWeight={800} fill={fg} fontFamily="system-ui, sans-serif" letterSpacing={-0.2}>{text}</text>
  </svg>
);

const Tomato = () => (
  <svg className="rating-icon" width={18} height={18} viewBox="0 0 18 18" aria-hidden="true">
    <circle cx={9} cy={10.5} r={7} fill="#e8352a" />
    <path d="M9 4.2c-1-.9-2.6-1.2-3.8-.6 1 .2 1.8.8 2.2 1.5-1.2-.2-2.5.2-3.1 1 1.4-.1 2.9.2 3.9.9.4-.6.8-1.1.8-1.1s.4.5.8 1.1c1-.7 2.5-1 3.9-.9-.6-.8-1.9-1.2-3.1-1 .4-.7 1.2-1.3 2.2-1.5-1.2-.6-2.8-.3-3.8.6z" fill="#3c9d37" />
  </svg>
);

const Splat = () => (
  <svg className="rating-icon" width={18} height={18} viewBox="0 0 18 18" aria-hidden="true">
    <path d="M9 2.5l1.4 3 3.1-1.4-1 3.2 3.3.8-2.8 1.9 2 2.7-3.3-.2.2 3.4L9 13.6l-2.9 2.3.2-3.4-3.3.2 2-2.7-2.8-1.9 3.3-.8-1-3.2 3.1 1.4z" fill="#6cae3e" />
  </svg>
);

const scoreBox = (n: number) => (n >= 61 ? '#5fbf3c' : n >= 40 ? '#f2c329' : '#e8484a');

export function RatingIcon({ score }: { score: Score }) {
  if (score.source === 'tmdb') return <Chip text="TMDB" bg="#0d253f" fg="#90cea1" />;
  if (score.source === 'imdb') return <Chip text="IMDb" bg="#f5c518" fg="#000" />;
  if (score.source === 'rt') return score.n >= 60 ? <Tomato /> : <Splat />;
  return (
    <svg className="rating-icon" width={18} height={18} viewBox="0 0 18 18" aria-hidden="true">
      <rect width={18} height={18} rx={3} fill={scoreBox(score.n)} />
      <text x={9} y={12.5} textAnchor="middle" fontSize={7.5} fontWeight={800} fill="#111" fontFamily="system-ui, sans-serif">MC</text>
    </svg>
  );
}
