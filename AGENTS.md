# Agent guide

Instructions for coding agents working in this repository.

## What this repository is

Singularity is an Intent OS: a kernel with no business vocabulary, standard modules, drivers and an interface used by people and agents alike. Read [README.md](README.md), [docs/architecture.md](docs/architecture.md), the [glossary](GLOSSARY.md) and the [decision records](docs/adr/) before changing anything.

## Rules

- This is a public repository. Never commit secrets, credentials, private hostnames, IP addresses, server paths, personal data, client data or internal notes. `scripts/check-public.sh` must pass before every commit.
- Keep dependencies minimal. A pull request that adds a dependency explains why it is needed and what it costs.
- The kernel contains no business vocabulary. Business words belong in modules.
- Only events change state. Never write to a projection directly.
- Every implementation issue states an end-to-end verification: the exact commands that prove the change works from the outside. Work is done when that verification passes in a clean checkout, run by someone other than the author.
- Write in plain English. Short sentences. No marketing language.

## Agent skills

### Issue tracker

Issues and the roadmap live in this repository's GitHub issues. See `docs/agents/issue-tracker.md`.

### Domain docs

Single context: `GLOSSARY.md` and `docs/adr/` at the repository root. See `docs/agents/domain.md`.
