// Builds a self-contained Node 22/24 production bundle of @muse/server for native desktop installers.
// Output directory (default: apps/server/dist):
//   main.mjs         — bundled ESM entrypoint (server + all @muse/* packages + fastify + pg)
//   migrations/      — PostgreSQL SQL migrations
//   packs/           — bundled attribute packs
//   package.json     — version metadata (read by diagnostics.ts via MUSE_APP_DIR)
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = join(ROOT, 'apps', 'server');
const OUT_DIR = resolve(process.env.MUSE_SERVER_OUT ?? join(SERVER_DIR, 'dist'));

async function loadRolldown() {
  try {
    return await import('rolldown');
  } catch {
    // Resolve rolldown shipped alongside Vite in apps/web.
    const { createRequire } = await import('node:module');
    const req = createRequire(join(ROOT, 'apps', 'web', 'package.json'));
    const viteEntry = req.resolve('vite');
    const viteReq = createRequire(viteEntry);
    const rolldownEntry = viteReq.resolve('rolldown');
    return await import(pathToFileURL(rolldownEntry).href);
  }
}

async function main() {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const rolldown = await loadRolldown();
  const build = await rolldown.rolldown({
    input: join(SERVER_DIR, 'src', 'main.ts'),
    platform: 'node',
    external: [
      /^node:/,
      // Optional native bindings referenced lazily by `pg` / `pg-pool`
      'pg-native',
      'pg-cloudflare',
    ],
    resolve: {
      conditionNames: ['node', 'import', 'default'],
    },
  });

  await build.write({
    file: join(OUT_DIR, 'main.mjs'),
    format: 'esm',
    sourcemap: false,
    codeSplitting: false,
    banner: `import { createRequire as __museCreateRequire } from 'node:module';\nconst require = __museCreateRequire(import.meta.url);\n`,
  });
  await build.close();

  await cp(join(SERVER_DIR, 'migrations'), join(OUT_DIR, 'migrations'), { recursive: true });
  await cp(join(SERVER_DIR, 'packs'), join(OUT_DIR, 'packs'), { recursive: true });
  await writeFile(
    join(OUT_DIR, 'package.json'),
    JSON.stringify({ name: '@muse/server', version: pkg.version, private: true, type: 'module' }, null, 2) + '\n',
    'utf8',
  );

  console.log(`Built @muse/server v${pkg.version} -> ${OUT_DIR}`);
}

await main();
