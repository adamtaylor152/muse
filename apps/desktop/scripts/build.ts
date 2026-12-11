// Compiles apps/desktop/src/{main,preload}.ts into apps/desktop/dist/ and stages server + web assets into resources/.
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DESKTOP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(DESKTOP_DIR, '..', '..');
const DIST_DIR = join(DESKTOP_DIR, 'dist');
const RESOURCES_DIR = join(DESKTOP_DIR, 'resources');

async function loadBundler() {
  try {
    return { kind: 'esbuild' as const, mod: await import('esbuild') };
  } catch {
    const { createRequire } = await import('node:module');
    const req = createRequire(join(REPO_ROOT, 'apps', 'web', 'package.json'));
    const viteEntry = req.resolve('vite');
    const viteReq = createRequire(viteEntry);
    const rolldownEntry = viteReq.resolve('rolldown');
    return { kind: 'rolldown' as const, mod: await import(pathToFileURL(rolldownEntry).href) };
  }
}

async function bundleDesktop() {
  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });

  const bundler = await loadBundler();
  const external = ['electron', 'electron-updater', /^node:/];

  if (bundler.kind === 'esbuild') {
    await bundler.mod.build({
      entryPoints: [join(DESKTOP_DIR, 'src', 'main.ts')],
      outfile: join(DIST_DIR, 'main.mjs'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      external: ['electron', 'electron-updater'],
    });
    await bundler.mod.build({
      entryPoints: [join(DESKTOP_DIR, 'src', 'preload.ts')],
      outfile: join(DIST_DIR, 'preload.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron'],
    });
  } else {
    const mainBuild = await bundler.mod.rolldown({
      input: join(DESKTOP_DIR, 'src', 'main.ts'),
      platform: 'node',
      external,
    });
    await mainBuild.write({ file: join(DIST_DIR, 'main.mjs'), format: 'esm', codeSplitting: false });
    await mainBuild.close();

    const preloadBuild = await bundler.mod.rolldown({
      input: join(DESKTOP_DIR, 'src', 'preload.ts'),
      platform: 'node',
      external: ['electron', /^node:/],
    });
    await preloadBuild.write({ file: join(DIST_DIR, 'preload.cjs'), format: 'cjs', codeSplitting: false });
    await preloadBuild.close();
  }
  // Copy raster PNG tray icons alongside dist/main.mjs so nativeImage.createFromPath finds 1x + @2x variants.
  for (const name of ['tray.png', 'tray@2x.png', 'trayTemplate.png', 'trayTemplate@2x.png']) {
    const src = join(DESKTOP_DIR, 'build', name);
    if (existsSync(src)) await cp(src, join(DIST_DIR, name));
  }
}

async function stageAppAssets() {
  const serverDist = process.env.MUSE_SERVER_OUT ? resolve(process.env.MUSE_SERVER_OUT) : join(REPO_ROOT, 'apps', 'server', 'dist');
  const webDist = join(REPO_ROOT, 'apps', 'web', 'dist');

  if (existsSync(join(serverDist, 'main.mjs'))) {
    const target = join(RESOURCES_DIR, 'server');
    if (resolve(serverDist) === resolve(target)) {
      console.log(`Server bundle already in staging dir -> ${target}`);
    } else {
      await rm(target, { recursive: true, force: true });
      await cp(serverDist, target, { recursive: true });
      console.log(`Staged server bundle -> ${target}`);
    }
  }

  if (existsSync(join(webDist, 'index.html'))) {
    const target = join(RESOURCES_DIR, 'web');
    if (resolve(webDist) === resolve(target)) {
      console.log(`Web bundle already in staging dir -> ${target}`);
    } else {
      await rm(target, { recursive: true, force: true });
      await cp(webDist, target, { recursive: true });
      console.log(`Staged web bundle -> ${target}`);
    }
  }
}

await bundleDesktop();
await stageAppAssets();
console.log(`Built @muse/desktop -> ${DIST_DIR}`);
