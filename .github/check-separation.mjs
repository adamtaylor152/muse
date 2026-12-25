// Fails when Muse 360 gains a way to play the library. It manages films, shows and music; a media server plays them.
// apps/server/test/no-playback.test.ts asks the running server the same thing.
// ponytail: patterns in the source, so it catches the known ways to send or show a file, not every one. The test and
// reviewers cover the rest.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = (name) => `apps/server/src/${name}`;

// What each rule finds, and the only files that may still hold it: the music streaming that is there today. The lists
// may get shorter. A new entry means a new way to play the library, which does not belong here.
const RULES = [
  ['sends a file from disk', /createReadStream\s*\(|\.sendFile\s*\(|@fastify\/static/, [src('music-audio.ts'), src('web.ts')]],
  ['streams owned music', /\b(?:sendAudioFileWithRange|streamAudioWithProfile)\b/, ['music-audio.ts', 'music-alexa.ts', 'music-connect.ts', 'music-power.ts', 'opensubsonic.ts'].map(src)],
  ['sends what a program makes, as a converted stream would be', /\.send\(\s*\w+\.stdout/, [src('music-audio.ts'), src('routes-people.ts')]], // routes-people: the backup
  ['makes a video stream', /['"]-hls_|['"]-f['"]\s*,\s*['"](?:hls|dash|mpegts)\b|\.m4s\b|\bsegment_time\b/, []],
  ['is a video player', /<video\b|\bhls\.js\b|\bMediaSource\b|\bshaka-player\b|\bvideo\.js\b/, []],
  ['makes a video element', /createElement\(\s*['"]video['"]/, ['apps/web/src/music-pip.tsx']], // the small music window: a drawn picture
  ['is a route or page that plays films', /['"`]\/?api\/(?:v1\/)?(?:video|playback)\/|path:\s*['"]\/?play\//, []],
];

// Products this one never names, as hashes: a list of names would itself name them.
const NAMES = new Set(['7f43726a4a8216c5fbdc7dc5b18718773d7cc5c37388dc9f644d93f7122fe07a']);

export const hash = (word) => createHash('sha256').update(word).digest('hex');

export function named(text, names = NAMES) {
  // Whole words, and the parts of joined ones: SomeName, some_name, some-name.
  const words = text.match(/[A-Za-z]+/g) ?? [];
  const parts = words.flatMap((w) => [w, ...(w.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? [])]);
  return [...new Set(parts.map((w) => w.toLowerCase()))].some((w) => names.has(hash(w)));
}

export function violations(file, text) {
  if (!/^(?:apps|packages)\/(?!.*\/test\/)|^package\.json$/.test(file) || !/\.(?:tsx?|m?js|json|html)$/.test(file)) return [];
  return RULES.filter(([, re, allowed]) => !allowed.includes(file) && re.test(text)).map(([why, re]) => `${why}: ${re.exec(text)[0]}`);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = [];
  for (const file of git('ls-files', '-z').split('\0').filter(Boolean)) {
    if (named(file)) found.push(`${file}: the file name names another product`);
    let body;
    try { body = readFileSync(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EISDIR') continue; throw e; }
    if (body.subarray(0, 8000).includes(0)) continue; // binary
    const text = body.toString('utf8');
    for (const v of violations(file, text)) found.push(`${file} ${v}`);
    text.split('\n').forEach((line, i) => { if (named(line)) found.push(`${file}:${i + 1} names another product`); });
  }
  // Pushed commits stay readable, so what they say counts too. Only the incoming ones: the rest cannot be changed.
  const base = /^0*$/.test(process.env.HYGIENE_BASE_SHA ?? '') ? 'origin/main' : process.env.HYGIENE_BASE_SHA;
  for (const entry of git('log', '--format=%h %B%x00', `${base}..HEAD`).split('\0')) if (named(entry)) found.push(`commit ${entry.trim().slice(0, 7)} names another product`);
  if (found.length) {
    console.error(`::error::${found.length} separation problem(s). Muse 360 does not play the library or name other products.\n${found.join('\n')}`);
    process.exit(1);
  }
  console.log('Separation rules hold.');
}
