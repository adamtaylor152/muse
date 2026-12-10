import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DelugeClient, NewznabIndexer, NzbgetClient, QBittorrentClient, RTorrentClient, SabnzbdClient, SlskdClient, SlskdIndexer, TransmissionClient,
  createDownloadClient, createIndexer, factory,
} from '../src/index.ts';

test('factory builds clients and indexers by implementation name', () => {
  const s = { url: 'http://host:1234' };
  assert.ok(factory({ implementation: 'QBittorrent', settings: s }) instanceof QBittorrentClient);
  assert.ok(factory({ implementation: 'transmission', settings: s }) instanceof TransmissionClient);
  assert.ok(factory({ implementation: 'Deluge', settings: s }) instanceof DelugeClient);
  assert.ok(factory({ implementation: 'rTorrent', settings: s }) instanceof RTorrentClient);
  assert.ok(factory({ implementation: 'Sabnzbd', settings: s }) instanceof SabnzbdClient);
  assert.ok(factory({ implementation: 'NZBGet', settings: s }) instanceof NzbgetClient);
  assert.ok(factory({ implementation: 'slskd', settings: s }) instanceof SlskdClient);
  assert.ok(factory({ implementation: 'slskd', role: 'client', settings: s }) instanceof SlskdClient);
  const slskIdx = factory({ implementation: 'slskd', role: 'indexer', settings: { ...s, searchWaitMs: 2000 } });
  assert.ok(slskIdx instanceof SlskdIndexer && slskIdx.protocol === 'soulseek');
  assert.ok(createDownloadClient('slskd', s) instanceof SlskdClient);
  assert.ok(createIndexer('slskd', s) instanceof SlskdIndexer);
  const idx = factory({ implementation: 'Torznab', settings: { url: 'http://jackett/api/v2.0/indexers/x/results/torznab', apiKey: 'k' } });
  assert.ok(idx instanceof NewznabIndexer && idx.protocol === 'torrent');
  assert.equal(createIndexer('newznab', { url: 'http://n', apiKey: 'k' }).protocol, 'usenet');
  assert.equal(createDownloadClient('sabnzbd', s).protocol, 'usenet');
  assert.throws(() => factory({ implementation: 'utorrent', settings: s }), /Unknown implementation "utorrent"/);
  assert.throws(() => createDownloadClient('torznab', { url: 'http://x', apiKey: 'k' }), /is an indexer/);
  assert.throws(() => createIndexer('nzbget', { url: 'http://x', apiKey: '' }), /is a download client/);
});
