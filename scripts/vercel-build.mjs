// Builds one of the two apps for Vercel, chosen by the PORTAL environment variable:
//   PORTAL=internal (default) → Mobi Global Platform
//   PORTAL=merchant           → Mobi Merchant Portal
// Each Vercel project sets PORTAL in Settings → Environment Variables. The chosen build is
// copied to dist/vercel, the single output directory vercel.json points to.
import { execSync } from 'node:child_process';
import { cpSync, rmSync, writeFileSync } from 'node:fs';

const portal = (process.env.PORTAL ?? 'internal').trim().toLowerCase();
const project = { internal: 'global-platform', merchant: 'merchant-portal' }[portal];
if (!project) {
  console.error(`Unknown PORTAL "${portal}". Use "internal" or "merchant".`);
  process.exit(1);
}
console.log(`Building ${project} (PORTAL=${portal})`);
execSync(`npx ng build ${project}`, { stdio: 'inherit' });
rmSync('dist/vercel', { recursive: true, force: true });
cpSync(`dist/${project}/browser`, 'dist/vercel', { recursive: true });
console.log(`Copied dist/${project}/browser → dist/vercel`);

// The Global Platform site also serves the Merchant Portal at /merchant, on the same origin, so the
// simulated data (browser storage) is shared: portal invitations, API keys and sub-merchant
// registrations made in one app show up in the other. vercel.json routes /merchant/* to it.
if (portal === 'internal') {
  execSync('npx ng build merchant-portal --base-href /merchant/ --output-path dist/merchant-embedded', { stdio: 'inherit' });
  cpSync('dist/merchant-embedded/browser', 'dist/vercel/merchant', { recursive: true });
  console.log('Copied the Merchant Portal → dist/vercel/merchant');
}

// Which environment this deployment is. Automatic on Vercel: the production deployment (main) is
// production, the `staging` branch is staging, any other branch is a preview. APP_ENV overrides. The app shows a banner for anything but production.
const branch = process.env.VERCEL_GIT_COMMIT_REF ?? '';
const appEnv = (process.env.APP_ENV ?? (process.env.VERCEL_ENV === 'production' ? 'production' : branch === 'staging' ? 'staging' : process.env.VERCEL_ENV === 'preview' ? 'preview' : 'production')).trim().toLowerCase();
writeFileSync('dist/vercel/environment.json', JSON.stringify({ name: appEnv, commit: process.env.VERCEL_GIT_COMMIT_SHA ?? '', branch: process.env.VERCEL_GIT_COMMIT_REF ?? '' }));
console.log(`Environment: ${appEnv}`);
