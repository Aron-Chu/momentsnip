# Releasing Momentsnip

One rule: the ZIP in the Chrome Web Store is built from a tagged commit that
anyone can read. The source goes public first, or at the same time, never after.
`static/THIRD-PARTY-NOTICES.txt` ships in the ZIP and sends people to a file in
this repository, so that file has to be there.

You need Node 22.12 or newer, Python 3.10 or newer, `ffmpeg`, `gh` signed in and
`gitleaks`. Run the commands in Git Bash, or in a shell on Linux or macOS. Set
these first, with the new version number:

```sh
V=0.1.48
ME="your-github-name"
MAIL="12345+your-github-name@users.noreply.github.com"   # GitHub, Settings, Emails shows yours
```

In the same GitHub settings, turn on **Keep my email addresses private** and
**Block command line pushes that expose my email**. A public commit can't be
taken back.

## 1. Get the version ready

1. Put the number in `package.json` and `manifest.base.json`, then run
   `npm install --package-lock-only`. The packaging script stops when the first
   two differ. The store never takes the same number twice.
2. Write the top entry in `CHANGELOG.md` for the people who use Momentsnip.
3. Run `npm ci` and `npm run check:full`.
4. Commit it all, and keep the commit's id: `C=$(git rev-parse HEAD)`.

## 2. Publish the source as one commit

Local work can have many commits, with a private email address in them. Publish
one commit on top of public `main` that holds the same files:

```sh
git fetch origin
git switch -c "release-$V" origin/main
git restore --source="$C" --staged --worktree :/
git diff --cached --exit-code "$C"                   # must print nothing
git -c user.name="$ME" -c user.email="$MAIL" commit -m "Momentsnip $V"
git log -1 --format='%ae %ce'                        # both the no-reply address
gitleaks git --log-opts="origin/main..HEAD" .        # must find nothing
git push origin "release-$V"
gh pr create --fill
```

Wait until **CI required**, the Security jobs and CodeQL are all green, and read
any new code scanning alert. Then merge it and check that `main` holds exactly
what you tested:

```sh
gh pr merge "release-$V" --squash --author-email "$MAIL"
git fetch origin
git diff --exit-code "$C" origin/main                # must print nothing
```

If `main` moved on in the meantime, the last command shows it. Take those changes
into your own copy, test again, and start this step over.

## 3. Tag it, build it twice, compare

Tag the merged commit, but don't push the tag yet. A plain tag like this one
carries no name or email.

```sh
git tag "v$V" origin/main
for d in a b; do
  git clone --quiet --branch "v$V" . "../release-$V-$d"
  npm ci --prefix "../release-$V-$d"
  npm run package:store --prefix "../release-$V-$d"
done
cat ../release-$V-{a,b}/dist/Momentsnip-$V.zip.sha256
gh run list --workflow ci.yml --branch main --limit 1   # open it: the hash is in the summary
```

All three hashes must be the same: build a, build b, and the one CI printed for
the merged commit. If one differs, stop and find out why. Delete the local tag
(`git tag -d "v$V"`) if the source has to change.

Load `../release-$V-a/dist/store` in Chrome, save one clip on a real page and
play the file.

## 4. GitHub Release

```sh
git push origin "v$V"
cd "../release-$V-a/dist"
gh release create "v$V" --verify-tag --title "Momentsnip $V" --notes "What changed: see CHANGELOG.md." \
  "Momentsnip-$V.zip" "Momentsnip-$V.zip.sha256"
```

Never move a tag, and never swap the ZIP of a release that is out. Make a new
version instead.

## 5. Chrome Web Store

1. Compare the file once more: `sha256sum "Momentsnip-$V.zip"`.
2. In the [developer dashboard](https://chrome.google.com/webstore/devconsole),
   open Momentsnip, choose **Package**, then **Upload new package**, and pick
   that same ZIP. Never build another one for the store.
3. Read the listing, the permission reasons and the privacy answers against this
   version. The words, pictures and privacy page must match what it does.
4. Submit for review. You can choose to publish by hand after the review.
5. Once it is live, install it from the store page in a clean Chrome profile.
   Check the version on `chrome://extensions` and save one clip.

## If a release goes wrong

**Go back to the version before.** In the developer dashboard, open **Package**
and choose **Roll back to previous version**. Chrome puts the older package out
again under a new, higher number, without a review, within minutes. Three things
to know before you press it:

- it throws away anything still waiting for review;
- rolling back a second time brings the bad version back;
- the older code meets settings the newer one saved, so try that locally first.

See [Chrome's own page](https://developer.chrome.com/docs/webstore/rollback).

**The first release has nothing to go back to.** Unpublish it in the dashboard.
People who already have it keep it until a fixed version is out.

Afterwards:

1. Add a line to the notes of the bad GitHub Release: what is wrong, and which
   version to use. Leave its tag and ZIP alone.
2. Say in `CHANGELOG.md` which number the store used for the rollback and which
   version it really is. The next version has to be higher than that number.
3. Fix it, and release again from step 1.
