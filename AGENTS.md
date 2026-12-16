# Momentsnip — agent pointer

Momentsnip is a Chrome extension (Manifest V3) that saves only a
chosen section of a web video as an MP4. It was split out of ReplayForge on
16 Dec 2026. It shares no code with ReplayForge; it can hand a
saved clip to ReplayForge's editor, which the user opens themselves.

## Read first

| Task | Document |
|------|----------|
| What it must do, and its limits | [docs/REQUIREMENTS.md](./docs/REQUIREMENTS.md) |
| How it works | [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) |
| Look and feel (neutral glass, one lime accent, no violet) | [docs/DESIGN.md](./docs/DESIGN.md) |
| Measured speeds | [docs/BENCHMARKS.md](./docs/BENCHMARKS.md) |
| Trying it as a user | [README.md](./README.md) |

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
(OSV-Scanner); CodeQL runs once the repository is public. Report security
issues as `SECURITY.md` says, never in a public issue.

## Rules

- Never claim a real-site, store or native-menu result that a person has not
  checked by hand. Tests use generated media on a local server.
- The picker is close to its gzip size budget. Cut elsewhere before it grows.
- Keep Linear issue IDs out of branch names, commit messages and PR text.
