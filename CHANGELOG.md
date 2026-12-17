# Changelog

## bug-hunt 1.1.2 — 2026-12-16
- Documentation only: README section "What to expect (measured)" with the results and limits of the blind benchmark.

## bug-hunt 1.1.1 — 2026-12-16
- Git listings are NUL-separated (`-z`): paths with quotes, spaces or non-ASCII characters are exact.
- The warning for an invalid spec branch says why (without echoing the value).
- `environment.trust_review`: when the change edits `.bug-hunt.yaml`, the commands, paths and URLs it would use are
  listed for the user's confirmation (not only the shell commands).

## bug-hunt 1.1.0 — 2026-12-16
Fixes from three independent adversarial reviews (of 1.0.x, of a 1.1.0 candidate, and a closure check).
- Closure check: the server-file rule is narrow (route-folder `actions`/`loaders`, `*.server.*`, `+server`, `server/`)
  and content decides (`"use client"` is always web) — Redux actions, loaders and locale files stay web; a spec whose PR
  cannot be resolved falls back to its branch only if that branch exists; `--init --merge` re-validates its output
  (exit 3 with a manual snippet instead of printing a broken file); URLs with `&` and non-ASCII paths accepted;
  `evidence_dir` must be a dedicated folder; unterminated `.env` quotes stop at the next `KEY=` line; shallow-clone
  warning.
- Second review: server code in fullstack frameworks (Next server actions / ORM modules, SvelteKit `+server`) is
  backend; non-ASCII paths kept (`core.quotePath=false`); whole config sections type-checked and path settings confined
  to the repo; `--init --merge` inserts missing keys into an existing config (comments kept); default branch chosen by
  nearest merge-base (a stale `develop` no longer wins); a spec whose PR cannot be resolved falls back to its branch;
  rejected values are nulled in the profile; `--init` services use each app's own port and Swagger path and find
  `*setup*` Playwright projects; width lists in docs are learned; huge hand-written files keep their first 2000 diff
  lines; the run cap fits a relaunch; OVERTURNED has a place in the report.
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
