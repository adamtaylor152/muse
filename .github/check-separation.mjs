// Fails when Muse 360 gains a way to play the library. It manages films, shows and music; a media server plays them.
// apps/server/test/no-playback.test.ts asks the running server the same thing.
// ponytail: patterns in the source, so it catches the known ways to send or show a file, not every one. The test and
// reviewers cover the rest.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = (name) => `apps/server/src/${name}`;

// What each rule finds, and how often the files that hold it today may: the music streaming that is still there. The
// counts may go down. One goes up, or a file is added, only when a reviewer agrees that the new code never sends or
// shows the library's media.
const RULES = [
  ['sends a file from disk', /createReadStream\s*\(|\.sendFile\s*\(|@fastify\/static|x-accel-redirect|x-sendfile/i, { [src('music-audio.ts')]: 2, [src('web.ts')]: 1 }],
  ['streams owned music', /\b(?:sendAudioFileWithRange|streamAudioWithProfile)\b/,
    { [src('music-audio.ts')]: 5, [src('music-alexa.ts')]: 2, [src('music-connect.ts')]: 4, [src('music-power.ts')]: 2, [src('opensubsonic.ts')]: 2 }],
  ['sends what a program makes, as a converted stream would be', /\.send\(\s*\w+\.stdout|\.stdout\b[^;\n]*\breply\.raw|['"]pipe:1['"]/, { [src('music-audio.ts')]: 3, [src('routes-people.ts')]: 1 }], // routes-people: the backup
  ['makes a video stream', /['"]-hls_|['"]-f['"]\s*,\s*['"](?:hls|dash|mpegts)\b|\.m4s\b|\bsegment_time\b|\bfrag_keyframe\b/, {}],
  ['is a video player', /<video\b|\bMediaSource\b|['"](?:hls\.js|shaka-player|video\.js|plyr|dashjs|mpegts\.js|flv\.js|vidstack|@vidstack\/[\w-]+)['"]/, {}],
  ['makes a video element', /createElement\(\s*['"]video['"]/, { 'apps/web/src/music-pip.tsx': 1 }], // the small music window: a drawn picture
  ['is a route or page that plays films', /['"`]\/?api\/(?:v1\/)?(?:video|playback)\/|path:\s*['"]\/?play\//, {}],
  ['is a route outside /api and /rest, where the server test does not look', /\bapp\.(?:get|post|put|patch|delete|all|route)(?:<[^(]*>)?\(\s*['"`]\/(?!api\/|rest\/)/, { [src('web.ts')]: 1 }],
];

// What a comment says is not what the code does. A comment starts a line or follows a space, so that an address
// (https://…) or a pattern ('/*') in a string does not hide the code after it.
const code = (text) => text.replace(/(^|[\s{])(?:\/\/.*$|\/\*[\s\S]*?\*\/)/gm, '$1'); // one pass: whichever starts first

const checked = (file) => /^(?:apps|packages)\/(?!.*\/test\/)|^package\.json$/.test(file) && /\.(?:tsx?|m?js|json|html)$/.test(file);

export function violations(file, text) {
  if (!checked(file)) return [];
  const body = code(text);
  return RULES.flatMap(([why, re, allowed]) => {
    const hits = [...body.matchAll(new RegExp(re.source, re.flags + 'g'))];
    const most = allowed[file] ?? 0;
    return hits.length > most ? [`${why}: ${hits.at(-1)[0]}${most ? ` (${hits.length} times, ${most} allowed)` : ''}`] : [];
  });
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
