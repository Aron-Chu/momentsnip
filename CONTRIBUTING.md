# Contributing

Thank you for looking. Bug reports help most: use the
[problem form](https://github.com/Aron-Chu/momentsnip/issues/new?template=bug.yml).
Report a security problem privately, as [SECURITY.md](SECURITY.md) says.

## Before you write code

Open an issue first for a new feature or a change to how something looks or
works, so nobody builds something that won't fit. Small fixes can go straight to
a pull request. What Momentsnip will and won't do is in
[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). Three rules decide most questions:

- it never clips protected (DRM) video, and offers no way around that;
- it sends nothing about you or your clips to anyone, and has no analytics;
- it asks for no new permission unless there is no other way.

## Set up and check

You need Node 22.12 or newer, and `ffmpeg` and `ffprobe` on your PATH.

```sh
npm ci
npm run check                     # types, unit and engine tests, store build, sizes, package rules
npx playwright install chromium   # once
npm run e2e                       # the extension in a real Chromium
```

The tests make their own video. Please don't add footage, and never point a test
at a real site.

A pull request needs a test that fails without the change. The size limits in
`scripts/build-config.mjs` are never raised to make a change fit: cut something
else. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit
together.

## Licence and name

By sending a change you agree that it is licensed under
[Apache-2.0](LICENSE), like the rest of the code.

The licence covers the code, not the name. If you publish your own version,
give it another name and icon, so people can tell it from this one.

Be kind to each other here: talk about the work, not the person.
