import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDroppingTodayMessage } from '../src/household-notify.ts';
import { renderSmartCollectionPosterSvg } from '../src/smart-collections.ts';

test('formatDroppingTodayMessage formats movies, TV premieres, and album drops cleanly', () => {
  const out = formatDroppingTodayMessage({
    date: '2026-12-12',
    movies: [{ id: '1', title: 'Dune: Messiah', year: 2026, releaseType: 'digital' }],
    episodes: [
      { workId: '2', showTitle: 'Severance', season: 3, episode: 1, episodeTitle: 'Cold Harbor', isSeasonPremiere: true },
    ],
    albums: [{ id: '3', title: 'In Rainbows II', artistName: 'Radiohead' }],
    total: 3,
  });

  assert.equal(out.title, 'Dropping Today on Muse 360 (2026-12-12)');
  assert.match(out.message, /Dune: Messiah \[Digital\]/);
  assert.match(out.message, /Severance S03E01 \(Premiere\)/);
  assert.match(out.message, /Radiohead — In Rainbows II/);
});

test('renderSmartCollectionPosterSvg generates valid escaped dark-cinema SVG poster', () => {
  const svg = renderSmartCollectionPosterSvg(
    {
      name: '4K Sci-Fi & Neo-Noir',
      mediaType: 'movie',
      seasonStart: '10-01',
      seasonEnd: '10-31',
      description: null,
    },
    [
      { title: 'Blade Runner 2049', year: 2017 },
      { title: 'Arrival', year: 2016 },
    ],
  );

  assert.ok(svg.startsWith('<?xml version="1.0"'));
  assert.ok(svg.includes('viewBox="0 0 600 900"'));
  assert.ok(svg.includes('MUSE 360 · MOVIES'));
  assert.ok(svg.includes('SEASONAL · 10-01 → 10-31'));
  assert.ok(svg.includes('4K Sci-Fi &amp;'));
  assert.ok(svg.includes('2 titles curated automatically'));
  assert.ok(svg.includes('Blade Runner 2049 (2017)'));
});
