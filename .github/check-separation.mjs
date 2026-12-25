// Fails when Muse 360 gains a way to play the library. It manages films, shows and music; a media server plays them.
// apps/server/test/no-playback.test.ts asks the running server the same thing.
// ponytail: patterns in the source, so it catches the known ways to send or show a file, not every one. The test and
// reviewers cover the rest.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = (name) => `apps/server/src/${name}`;

// What each rule finds, and the only files that may still hold it: the music streaming that is there today. The lists
// may get shorter. An entry is added only when a reviewer agrees that the file never sends or shows the library's media.
const RULES = [
  ['sends a file from disk', /createReadStream\s*\(|\.sendFile\s*\(|@fastify\/static|x-accel-redirect|x-sendfile/i, [src('music-audio.ts'), src('web.ts')]],
  ['streams owned music', /\b(?:sendAudioFileWithRange|streamAudioWithProfile)\b/, ['music-audio.ts', 'music-alexa.ts', 'music-connect.ts', 'music-power.ts', 'opensubsonic.ts'].map(src)],
  ['sends what a program makes, as a converted stream would be', /\.send\(\s*\w+\.stdout|\.stdout\b[^;\n]*\breply\.raw|['"]pipe:1['"]/, [src('music-audio.ts'), src('routes-people.ts')]], // routes-people: the backup
  ['makes a video stream', /['"]-hls_|['"]-f['"]\s*,\s*['"](?:hls|dash|mpegts)\b|\.m4s\b|\bsegment_time\b|\bfrag_keyframe\b/, []],
  ['is a video player', /<video\b|\bMediaSource\b|['"](?:hls\.js|shaka-player|video\.js|plyr|dashjs|mpegts\.js|flv\.js|vidstack|@vidstack\/[\w-]+)['"]/, []],
  ['makes a video element', /createElement\(\s*['"]video['"]/, ['apps/web/src/music-pip.tsx']], // the small music window: a drawn picture
  ['is a route or page that plays films', /['"`]\/?api\/(?:v1\/)?(?:video|playback)\/|path:\s*['"]\/?play\//, []],
  ['is a route outside /api and /rest, where the server test does not look', /\bapp\.(?:get|post|put|patch|delete|all|route)(?:<[^(]*>)?\(\s*['"`]\/(?!api\/|rest\/)/, [src('web.ts')]],
];

// What a comment says is not what the code does. A comment starts a line or follows a space, so that an address
// (https://…) or a pattern ('/*') in a string does not hide the code after it.
const code = (text) => text.replace(/(^|[\s{])\/\*[\s\S]*?\*\//g, '$1').replace(/(^|\s)\/\/.*$/gm, '$1');

const checked = (file) => /^(?:apps|packages)\/(?!.*\/test\/)|^package\.json$/.test(file) && /\.(?:tsx?|m?js|json|html)$/.test(file);

export function violations(file, text) {
  if (!checked(file)) return [];
  const body = code(text);
  return RULES.filter(([, re, allowed]) => !allowed.includes(file) && re.test(body)).map(([why, re]) => `${why}: ${re.exec(body)[0]}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = [];
  for (const file of execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean)) {
    if (!checked(file) || !existsSync(file)) continue;
    for (const v of violations(file, readFileSync(file, 'utf8'))) found.push(`${file} ${v}`);
  }
  if (found.length) {
    console.error(`::error::${found.length} separation problem(s). Muse 360 does not play the library; a media server does.\n${found.join('\n')}`);
    process.exit(1);
  }
  console.log('Separation rules hold.');
}
