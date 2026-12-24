import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '@muse/mediaserver';
import { explainFailure } from '../src/explain.ts';

const netErr = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

test('network failures say what is wrong and where to look', () => {
  // The clients wrap fetch failures as "Can't reach host:port" and keep the reason on `cause`.
  const refused = new Error("Can't reach 10.0.0.5:8080", { cause: netErr('ECONNREFUSED') });
  assert.equal(explainFailure(refused, 'qbittorrent', 'qBit'),
    'Nothing is accepting connections at 10.0.0.5:8080. qBit may be stopped, or the port in Settings → Download clients may be wrong. In qBittorrent, the Web UI has to be switched on under Tools → Options → Web UI (its usual port is 8080).');
  assert.match(explainFailure(netErr('ENOTFOUND'), 'sabnzbd'), /^The address for SABnzbd couldn’t be found\. .*Docker container name/);
  assert.match(explainFailure(netErr('DEPTH_ZERO_SELF_SIGNED_CERT'), 'jellyfin', 'Den'), /^Den’s security certificate wasn’t accepted\./);
  // Never steer anyone to plain http: the API key travels over that address.
  assert.doesNotMatch(explainFailure(netErr('DEPTH_ZERO_SELF_SIGNED_CERT'), 'jellyfin', 'Den'), /http:/);
  // An HTTP answer whose address or body mentions a certificate is still a sign-in failure, and Emby gets Emby's own guidance.
  assert.match(explainFailure(new HttpError(401, 'https://certificate.example/System/Info', 'certificate required'), 'emby', 'Den'), /^Den rejected the sign-in\./);
  assert.match(explainFailure(new HttpError(401, 'https://emby.example/System/Info', 'Unauthorized'), 'emby', 'Den'), /make a new one in Emby/);
  // The same holds when the client has already turned the answer into text.
  assert.match(explainFailure('API key rejected (certificate required)', 'newznab', 'NZBexample'), /^NZBexample rejected the sign-in\./);
  assert.match(explainFailure('Indexer returned HTTP 500: certificate store unavailable', 'newznab', 'NZBexample'), /error of its own \(HTTP 500\)/);
  assert.match(explainFailure(netErr('ECONNRESET'), 'plex'), /http:\/\/ where https:\/\/ is needed/);
  assert.match(explainFailure(new Error('Timed out waiting for nas:9091'), 'transmission'), /^Transmission didn’t answer in time at nas:9091\./);
  // Only the text survived (a client's test() result): still useful, without a guessed cause.
  assert.match(explainFailure("Can't reach nas:6789", 'nzbget'), /^NZBGet couldn’t be reached at nas:6789\. Check that it’s running/);
});

test('sign-in and HTTP failures point at the right setting in the right app', () => {
  assert.match(explainFailure(new Error('Wrong username or password'), 'deluge'), /^Deluge rejected the sign-in\. .*web UI password/);
  assert.match(explainFailure('API key rejected', 'torznab', 'Open Tracker'), /^Open Tracker rejected the sign-in\. .*Jackett dashboard/);
  const plex401 = new HttpError(401, 'https://discover.provider.plex.tv/library/sections/watchlist/all?X-Plex-Token=abc', '{"Error":{"message":"Invalid token"}}');
  const said = explainFailure(plex401, 'plex-user');
  assert.equal(said, 'Plex rejected the sign-in. Their Plex sign-in has expired or been revoked. Signing in with Plex again fixes this.');
  assert.doesNotMatch(said, /abc|http|\{/);
  assert.match(explainFailure(new Error('Transmission returned HTTP 403'), 'transmission'), /allowed list/);
  assert.match(explainFailure(new Error('rTorrent returned HTTP 404'), 'rtorrent'), /\/RPC2/);
  assert.match(explainFailure(new Error('Trakt answered 429'), 'trakt'), /^Trakt is limiting how often/);
  assert.match(explainFailure(new Error('Prowlarr returned HTTP 502'), 'prowlarr'), /proxy \(HTTP 502\)/);
  assert.match(explainFailure(new Error('Subsonic ping failed (500)'), 'subsonic', 'Navidrome'), /^Navidrome ran into an error of its own \(HTTP 500\)/);
});

test('file errors name the path; messages already written for people are kept', () => {
  const fsErr = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code, syscall: 'rename', path });
  assert.match(explainFailure(fsErr('ENOSPC', '/media/Movies')), /^The disk is full.*“\/media\/Movies”/);
  assert.match(explainFailure(fsErr('EACCES', '/media/Movies')), /isn’t allowed to read or write “\/media\/Movies”/);
  assert.match(explainFailure(fsErr('ENOENT', '/downloads/x.mkv')), /^“\/downloads\/x\.mkv” isn’t there/);
  const own = 'qBittorrent has temporarily banned this IP after too many failed logins';
  assert.equal(explainFailure(new Error(own), 'qbittorrent'), `${own}.`);
  assert.equal(explainFailure('', 'sabnzbd', 'SAB'), 'SAB didn’t respond.');
});
