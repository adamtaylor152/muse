import { DelugeClient } from './clients/deluge.ts';
import { NzbgetClient } from './clients/nzbget.ts';
import { QBittorrentClient } from './clients/qbittorrent.ts';
import { RTorrentClient } from './clients/rtorrent.ts';
import { SabnzbdClient } from './clients/sabnzbd.ts';
import { TransmissionClient } from './clients/transmission.ts';
import { NewznabIndexer, type NewznabOptions } from './indexers/newznab.ts';
import type { ClientSettings, DownloadClient } from './types.ts';

const CLIENTS: Record<string, new (s: ClientSettings) => DownloadClient> = {
  qbittorrent: QBittorrentClient,
  transmission: TransmissionClient,
  deluge: DelugeClient,
  rtorrent: RTorrentClient,
  sabnzbd: SabnzbdClient,
  nzbget: NzbgetClient,
};

export const downloadClientImplementations = Object.keys(CLIENTS);
export const indexerImplementations = ['torznab', 'newznab'];

export type AcquireConfig =
  | { implementation: string; settings: ClientSettings }
  | { implementation: string; settings: Omit<NewznabOptions, 'kind'> };

/** Builds a download client or indexer from `{ implementation, settings }` (implementation is case-insensitive). */
export function factory(config: AcquireConfig): DownloadClient | NewznabIndexer {
  const impl = config.implementation.toLowerCase();
  if (impl === 'torznab' || impl === 'newznab') {
    const s = config.settings as Omit<NewznabOptions, 'kind'>;
    return new NewznabIndexer({ ...s, kind: impl });
  }
  const Client = CLIENTS[impl];
  if (!Client) throw new Error(`Unknown implementation "${config.implementation}"`);
  return new Client(config.settings as ClientSettings);
}

export function createDownloadClient(implementation: string, settings: ClientSettings): DownloadClient {
  const out = factory({ implementation, settings });
  if (out instanceof NewznabIndexer) throw new Error(`"${implementation}" is an indexer, not a download client`);
  return out;
}

export function createIndexer(implementation: string, settings: Omit<NewznabOptions, 'kind'>): NewznabIndexer {
  const out = factory({ implementation, settings });
  if (!(out instanceof NewznabIndexer)) throw new Error(`"${implementation}" is a download client, not an indexer`);
  return out;
}
