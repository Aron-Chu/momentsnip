# Security policy

## Which versions get fixes

Security fixes go into the newest version only, and older versions are not
patched. If you installed Momentsnip from the Chrome Web Store, Chrome updates
it for you. If you built it from source, build again from the newest `main`.

## Reporting a vulnerability

Do **not** open a public issue, discussion or pull request with exploit
details, proof-of-concept code or secrets.

Report it privately through GitHub: on this repository, open **Security →
[Report a vulnerability](https://github.com/Aron-Chu/momentsnip/security/advisories/new)**.
That is the only reporting channel; there is no security mailbox.

Please say:

- **which version you have.** Open `chrome://extensions`, find Momentsnip and
  choose **Details**: the number is under **Version**. If you built it
  yourself, add the commit (`git rev-parse HEAD`);
- your Chrome version (`chrome://version`) and system;
- whether **Work on all sites** was on;
- the steps, and what someone could do with the flaw.

## What counts

The extension runs on pages you open, with the permissions in
`manifest.base.json`. These are in scope:

- a web page, an embedded frame or another extension using Momentsnip to fetch,
  read or save something the user did not choose, or to reach a private network
  address;
- getting around the rules in [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md), such
  as clipping protected (DRM) video or a site on the store build's blocked list;
- a downloaded file or a setting written somewhere other than where the user
  asked;
- anything in the build or CI that could put code into a package nobody
  reviewed.

Whether a clip may be saved and reused is for the person who saves it and the
site's terms; that is not a vulnerability.

## Licence

Apache-2.0: see [LICENSE](LICENSE).
