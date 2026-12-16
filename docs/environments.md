# Environments: production and staging

- **Production** = what `main` deploys today (two Vercel projects: `global-platform-prototype`, `mobi-merchant-portal`).
- **Staging** = a second copy of the same two projects, built from the `staging` branch, with `APP_ENV=staging`.

## How it works in the repo

- `scripts/vercel-build.mjs` writes `environment.json` automatically: the production deployment (`main`) = production, the `staging` branch = staging, any other branch = preview. No Vercel setting is needed; `APP_ENV` is an optional override.
- Both apps show a small amber banner (`staging · <commit>`) for anything other than production. Local runs show a grey `local` banner. Production shows nothing.
- All simulated data lives in the browser's storage, which is per website address. Staging and production are different addresses, so their data never mixes.

## One-time setup in Vercel (needs your dashboard; I can't reach Vercel from here)

- Option A (simplest): in each of the two existing projects, add a **Preview** environment variable `APP_ENV=staging`, scoped to the Git branch `staging`. The `staging` branch then gets a stable branch URL, e.g. `<project>-git-staging-<team>.vercel.app`.
- Option B (cleaner): create two new projects from the same repo (`PORTAL=internal` and `PORTAL=merchant`), set production branch = `staging`, `APP_ENV=staging`. Gives clean staging domains and separate settings.
- Optional: put Vercel Authentication or a password in front of staging.

## Release flow (suggested)

- Feature branches (`claude/...`) → PR into `staging` → test on the staging URL → PR `staging` → `main` (production).
- Nothing reaches production without passing through staging first.
