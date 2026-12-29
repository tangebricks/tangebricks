# Security Policy

## Supported versions

Tangebricks is pre-1.0. Fixes land on `main` and reach npm in the next release. Older versions are not patched: upgrade
to the newest one ([versioning policy](docs/versioning.md), [upgrading an app](docs/upgrading-an-app.md)).

| Version | Supported |
|---------|-----------|
| `main`  | Yes       |
| the newest release of each `@tangebricks/*` package on npm | Yes |
| anything older | No |

## Reporting a vulnerability

Report vulnerabilities privately through GitHub private vulnerability reporting:

https://github.com/tangebricks/tangebricks/security/advisories/new

Do not open a public issue, pull request or discussion for a suspected vulnerability.

Please include what you found, how to reproduce it, and the impact you expect.

## What to expect

- We aim to acknowledge your report within 5 business days.
- We will keep you updated as we investigate, and tell you when a fix lands on `main` and when it is released.
- We will credit you in the advisory unless you ask us not to.

## Scope

In scope: the code in this repository (the studio web app, studio API, bricks, packages,
scripts and GitHub Actions workflows).

Out of scope: third-party services and dependencies themselves (report those upstream),
denial of service through volume, and social engineering.

## Safe harbour

We will not pursue or support legal action against anyone who makes a good-faith effort to
follow this policy, avoids privacy violations and service disruption, and gives us reasonable
time to fix an issue before disclosing it.
