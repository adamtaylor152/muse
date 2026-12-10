// electron-builder afterSign hook: notarizes signed macOS builds when Apple credentials are configured.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export default async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const { APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID } = process.env;
  if (!APPLE_ID || !APPLE_APP_SPECIFIC_PASSWORD || !APPLE_TEAM_ID) {
    console.log('Skipping macOS notarization (APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set).');
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = join(context.appOutDir, `${appName}.app`);
  const zipPath = join(context.appOutDir, `${appName}-notarize.zip`);

  console.log(`Submitting ${appPath} to Apple notarytool…`);
  execFileSync('ditto', ['-c', '-k', '--keepParent', appPath, zipPath], { stdio: 'inherit' });
  try {
    try {
      execFileSync(
        'xcrun',
        [
          'notarytool',
          'submit',
          zipPath,
          '--apple-id',
          APPLE_ID,
          '--password',
          APPLE_APP_SPECIFIC_PASSWORD,
          '--team-id',
          APPLE_TEAM_ID,
          '--wait',
        ],
        { stdio: 'inherit' },
      );
    } catch {
      const sanitized = new Error(
        'macOS notarization failed (check APPLE_ID, APPLE_TEAM_ID, APPLE_APP_SPECIFIC_PASSWORD, and notarytool output above).',
      );
      sanitized.stack = sanitized.message;
      throw sanitized;
    }
    execFileSync('xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });
    console.log('macOS notarization and stapling complete.');
  } finally {
    execFileSync('rm', ['-f', zipPath]);
  }
}
