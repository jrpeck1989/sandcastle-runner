# Agent Instructions

## Quality checks

Run `npm run check` (typecheck, lint, build, and Vitest) before finishing changes. Keep `src/core/` 100% pure (zero I/O and zero `@ai-hero/sandcastle` imports).

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues (`jrpeck1989/sandcastle-runner`) via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root, created lazily). See `docs/agents/domain.md`.
