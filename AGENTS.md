# Momentsnip — agent pointer

Momentsnip is a Chrome extension (Manifest V3) that saves only a
chosen section of a web video as an MP4. It was split out of the Tiltup
editor's codebase on 16 Dec 2026 and shares no code with it. The developer
build can hand a saved clip to Tiltup, which the user opens themselves; the
Web Store build leaves that hand-off out. Website:
https://momentsnip.com/.

## Read first

| Task | Document |
|------|----------|
| What it must do, and its limits | [docs/REQUIREMENTS.md](./docs/REQUIREMENTS.md) |
| How it works | [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) |
| Look and feel (Stub: warm ink, a lime Save stub, dotted perforations, the orange mark and menu band, no violet) | [docs/DESIGN.md](./docs/DESIGN.md) |
| Measured speeds | [docs/BENCHMARKS.md](./docs/BENCHMARKS.md) |
| Trying it as a user | [README.md](./README.md) |
| Making a release | [docs/RELEASING.md](./docs/RELEASING.md) |

## Commands

```sh
npm ci
npm run check      # types, unit, engine, store build, size budgets, package rules
npm run e2e        # Chromium with the extension loaded
```

Needs Node 22 or newer, and `ffmpeg` and `ffprobe` on PATH. CI runs both
commands on every pull request; see `.github/workflows/ci.yml`.
`.github/workflows/security.yml` audits the workflows (zizmor), scans new
commits for secrets (gitleaks) and the lockfiles for known vulnerabilities
(OSV-Scanner), and CodeQL reads the code. Report security
issues as `SECURITY.md` says, never in a public issue.

## Rules

- Never claim a real-site, store or native-menu result that a person has not
  checked by hand. Tests use generated media on a local server.
- The service worker, boot and picker bundles are close to their gzip size
  budgets. Cut elsewhere before one grows; never raise a budget.
- Hand-off code (Tiltup) reads `__PC_HANDOFF__` bare, so the store build drops
  it; its popup markup sits between `handoff` comment markers and its messages
  are listed in `HANDOFF_MESSAGES` (`scripts/build-config.mjs`).
- Links to the website come from `SITE_LINKS` in `src/shared/site.ts`: short
  `momentsnip.com/go/...` addresses the site redirects. Change where they lead
  on the site, not here.
- Keep private tracker ids out of branch names, commit messages, PR text and files.
