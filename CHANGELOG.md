# Changelog

## bug-hunt 1.1.0 — 2026-12-16
Fixes from an independent adversarial review of 1.0.x.
- **Diff selection is explicit:** no silent fallback to the last commit. Warnings and an empty diff for: not a git repo,
  unresolved `--pr`, unknown refs, no default branch (also tries `origin/HEAD`), base == head, uncommitted changes.
  New `--worktree`. Huge, binary and generated files are excluded from signal detection with a warning.
- **Classification:** tests, e2e specs, docs and generated files never count as code; `app/api/**`, `pages/api/**`,
  `server/**`, `*.controller|entity|resolver|repository|dto…` are backend; in a package that ships a web app,
  everything else is web (API clients, hooks, libs); React/Vue component libraries are web; manifests at any depth;
  workspaces (pnpm, turbo, Nx `project.json` executors, npm/yarn); word-boundary signal patterns.
- **Config:** new YAML reader (lists at key indent, lists of maps, flow maps, block scalars, `---`), clear
  `file:line: reason` errors with exit code 2, type validation after merging, robust `.env` reading.
- **Real execution:** `app.services[]`, `app.auth` (storage_state, setup_command, credential env NAMES, API token env),
  `app.isolated` (read-only HTTP/browser probes against a non-isolated app), `db.seed`, browser tooling detection.
- **Design rules per repo:** `design:` section (docs, tokens, component library, contrast, scales, rules), automatic
  pickup of `/nybo-design` contracts, new `design-conformance` category and catalog.
- **`--init`:** discovers dev port, Playwright baseURL / storageState / setup project / credential env names,
  docker-compose services, Nest Swagger/health routes, design docs/tokens/library; picks the newest probe and lists the
  others; with an existing config proposes only missing keys (never overwrites).
- **Orchestration:** `--deep` scales verifier budgets too; watchdogs derived from budgets; `models` passed explicitly to
  the named agents; batch ids are path-safe (`__`) and carry their `catalogs`; evidence paths defined
  (`evidence.run_dir`, relative `probe_copy`) and git-excluded; the verifier re-checks up to 2 refuted hypotheses;
  the profile is rerun inside the worktree when the checkout does not contain the head.

## bug-hunt 1.0.1 — 2026-12-16
- Security: no shell anywhere (argument arrays), validated refs/URLs/env values, no `{password}` placeholder, changes to
  `.bug-hunt.yaml` need explicit confirmation.

## bug-hunt 1.0.0 — 2026-12-16
- First release.
