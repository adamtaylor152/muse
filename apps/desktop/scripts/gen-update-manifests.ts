// Generates merged electron-updater YAML manifests (latest-mac.yml, latest.yml, latest-linux.yml, latest-linux-arm64.yml)
// and SHA256SUMS.txt across all matrix release artifacts in a single race-free fan-in CI job.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type ArtifactFile = { name: string; size: number; sha512: string; sha256: string };

export function formatUpdateYaml(version: string, files: ArtifactFile[], releaseDate: string): string {
  const primary = files[0];
  if (!primary) throw new Error('At least one file is required to generate an update manifest');
  const lines = [
    `version: ${version}`,
    'files:',
    ...files.flatMap((f) => [
      `  - url: ${f.name}`,
      `    sha512: ${f.sha512}`,
      `    size: ${f.size}`,
    ]),
    `path: ${primary.name}`,
    `sha512: ${primary.sha512}`,
    `releaseDate: '${releaseDate}'`,
  ];
  return lines.join('\n') + '\n';
}

export async function generateReleaseManifests(
  dir: string,
  version: string,
  releaseDate = new Date().toISOString(),
): Promise<string[]> {
  const entries = (await readdir(dir)).sort();
  const artifacts: ArtifactFile[] = [];

  for (const name of entries) {
    if (!/\.(dmg|zip|exe|AppImage|deb|rpm)$/i.test(name)) continue;
    const full = join(dir, name);
    const st = await stat(full);
    if (!st.isFile()) continue;
    const buf = await readFile(full);
    artifacts.push({
      name,
      size: st.size,
      sha512: createHash('sha512').update(buf).digest('base64'),
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
  }

  const written: string[] = [];
  const writeYaml = async (filename: string, subset: ArtifactFile[]) => {
    if (!subset.length) return;
    await writeFile(join(dir, filename), formatUpdateYaml(version, subset, releaseDate), 'utf8');
    written.push(filename);
  };

  // macOS: Squirrel/electron-updater looks up arm64 & x64 .zip (and optionally .dmg) entries in latest-mac.yml.
  const macFiles = artifacts.filter((a) => /-mac-(arm64|x64)\.(zip|dmg)$/i.test(a.name))
    .sort((a, b) => (a.name.endsWith('.zip') ? 0 : 1) - (b.name.endsWith('.zip') ? 0 : 1) || a.name.localeCompare(b.name));
  await writeYaml('latest-mac.yml', macFiles);

  // Windows: NSIS .exe installer in latest.yml.
  const winFiles = artifacts.filter((a) => /-win-x64\.exe$/i.test(a.name));
  await writeYaml('latest.yml', winFiles);

  // Linux x64/x86_64 & arm64/aarch64: AppImage in latest-linux.yml and latest-linux-arm64.yml.
  const linuxX64 = artifacts.filter((a) => /-linux-(x64|x86_64|amd64)\.AppImage$/i.test(a.name));
  await writeYaml('latest-linux.yml', linuxX64);

  const linuxArm64 = artifacts.filter((a) => /-linux-(arm64|aarch64)\.AppImage$/i.test(a.name));
  await writeYaml('latest-linux-arm64.yml', linuxArm64);

  if (artifacts.length) {
    const sums = artifacts.map((a) => `${a.sha256}  ${a.name}`).join('\n') + '\n';
    await writeFile(join(dir, 'SHA256SUMS.txt'), sums, 'utf8');
    written.push('SHA256SUMS.txt');
  }

  return written;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const dir = resolve(process.argv[2] ?? '.');
  const version = (process.argv[3] ?? '').replace(/^v/i, '');
  if (!version) {
    console.error('Usage: node apps/desktop/scripts/gen-update-manifests.ts <artifacts-dir> <version>');
    process.exit(1);
  }
  const files = await generateReleaseManifests(dir, version);
  console.log(`Generated release manifests for v${version}: ${files.join(', ') || '(none)'}`);
}
