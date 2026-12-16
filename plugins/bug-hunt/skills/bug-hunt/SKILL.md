---
name: bug-hunt
description: Adversarial bug hunt on an already-built change (a spec, a PR or a branch) using parallel hunter agents plus an independent verifier; only what a failing probe reproduces counts as a bug. Detects backend, web, responsive UI, design conformance, PWA and mobile (React Native/Expo, Flutter, Capacitor, native), reads the repo's own rules and design docs, and picks attack categories from the diff. Never fixes code — hands proven bugs to a fix flow. Use for "/bug-hunt <spec>", "bug hunt <spec>", "haz bug hunt de <spec>", "busca bugs en el PR #N", "pasada adversarial sobre <spec>", "/bug-hunt --init". Works with or without nybo (--pr, --base/--head, --worktree).
---

# bug-hunt

On-demand adversarial pass over a change that is already built. Core rule: **nothing is a bug unless a probe that
fails reproduces it**; a second agent that never saw the hunter's reasoning reruns it and decides.

`SKILL_DIR` = the folder that contains this SKILL.md (as a plugin: `${CLAUDE_PLUGIN_ROOT}/skills/bug-hunt`). Every
path below is relative to it; never hardcode a home directory. `$TMP` = `mktemp -d`.

Arguments: `<spec>` (nybo spec name, a spec folder or a spec file) | `--pr <n>` | `--base <ref> [--head <ref> |
--worktree]`. Options: `--only backend,web,mobile`, `--categories a,b`, `--deep` (all budgets × deep_multiplier),
`--init`.

## Configuration (layered, all optional)
`SKILL_DIR/config/defaults.yaml` < `~/.config/bug-hunt/config.yaml` (person) < `<repo>/.bug-hunt.yaml` (team). Sections:
`language`, `budgets`, `models`, `rules_sources`, `responsive`, `mobile`, `design` (docs, tokens, contrast, component
library, scales, free-text rules), `db` (disposable DB bootstrap/drop/seed), `app` (healthcheck, base_url,
`isolated`, `services[]`, `auth`), `categories`, `handoff`, `evidence_dir`, `probe_dir_name`.
An invalid config makes the profile exit 2 with `bug-hunt config: <file>:<line>: <reason>`: show it and stop.

## /bug-hunt --init (set up or extend a repo config)
1. `node SKILL_DIR/scripts/profile.js --init` prints a proposal: stack, workspaces, dev port, Playwright baseURL /
   storageState / setup project / credential env var NAMES, docker-compose services, Nest Swagger or health route,
   the most recently changed probe with `--bootstrap/--drop` (alternatives listed), design docs, token files and
   component library, viewports repeated in the repo rules; `TODO` comments for what it could not find.
2. If the repo already has a config, the proposal lists ONLY the keys it is missing — never append that block (its
   sections would repeat). Run `profile.js --init --merge`: it prints the whole existing file with the missing keys
   inserted under their sections, keeping the user's values and comments. Show the diff, write it only after the OK.
   If several probes with `--bootstrap/--drop` exist, ask which one the team uses (the proposal picks the most
   recently changed and lists the rest).
3. Ask the user only the TODOs. Tell them to commit the file if the team should share it.

## 1. Profile (no agents, ≤ 2 minutes)
```bash
node SKILL_DIR/scripts/profile.js --spec <spec> [--pr N] [--base X [--head Y | --worktree]] [--only ...] [--categories ...] [--deep] > "$TMP/profile.json"
```
Read it. Key fields: `run_id`; `config` (sources, language, models, budgets incl. `hunter_watchdog_minutes`,
`verifier_watchdog_minutes`, `no_progress_minutes`, `run_max_minutes`; handoff); `spec`; `evidence`
(`run_dir`, `probes_dir`, `git_exclude`); `diff` (source, base, head, `head_sha`, `worktree`, files,
`skipped_for_signals`, `checkout_contains_head`); `packages`, `workspaces`, `surfaces`; `rule_files`;
`responsive`; `design`; `mobile`; `environment` (database, app: up/isolated/services/auth/browser,
`config_changed_in_diff`); `categories`; `batches` (each with `catalogs`); `warnings`.

**Stop and ask** (do not hunt) when `diff.files` is 0 or `diff.source` is `invalid-ref`, `unresolved-pr` or
`no-default-branch` (the warnings say why). A resolved diff with a warning (e.g. "using the spec branch because the PR
could not be resolved", "compared against main (nearest merge-base…)") is fine: show the warning in the summary. Summary for the user (3–6 lines):
surfaces, files (and skipped ones), categories, batches, DB / app / auth / services availability, isolation.
If the diff has > 150 code files, propose `--only` before continuing.

Report language: `config.language`; `auto` = the language the user is writing in.

## 2. Prepare (once per run)
- `EVIDENCE = evidence.run_dir`. Create it and `evidence.probes_dir`; copy `profile.json` there. Add every entry of
  `evidence.git_exclude` to `.git/info/exclude` (evidence and probe folders are never committable).
- **Code under attack = `diff.head`.** If `diff.checkout_contains_head` is false, create a throwaway worktree
  (`git worktree add --detach "$TMP/wt" <diff.head_sha>`; symlink dependencies from the main checkout when the
  lockfile did not change) and **rerun the profile inside it** with the same arguments plus `--run-id <run_id>`, so
  manifests, rules and design docs match the code. Never switch the user's branch, never stash.
- **Trust check:** if `environment.config_changed_in_diff` is true, the change under attack edits the repo config:
  show `environment.trust_review` (the commands it would run, the paths it would write, git-exclude or delete, the URLs
  it would call) and continue only after the user's explicit OK. Never run a command whose placeholders resolved to null.
- **Database** (only if `environment.database.needed`): run `database.bootstrap` with `{name}` =
  `database.suggested_name` and `{host,port,user,source}` from `database.connection` (the command reads the password
  from the env file itself; never put a password on a command line). Then `database.seed` if set. No bootstrap →
  DB hypotheses will be `unproven`; say so. Batches sharing the DB each seed their own tenant / id range.
- **App and auth** (only if `environment.app.up`): if `auth.storage_state` is set but missing and `auth.setup_command`
  is set, run it (trust check applies). Credentials are passed only as env var NAMES (`auth.credential_env`); never
  read or print their values. Services with `up: false` → tell the user which flows will be `unproven`.
- **Isolation:** `environment.app.isolated` false (default) = the running app writes to the developer's database, so
  HTTP and browser probes must be **read-only** (no POST/PUT/PATCH/DELETE, no form submits that persist). Write
  scenarios run against the disposable DB at handler/service level, or stay `unproven`.

## 3. Hunt (parallel agents, one message, background)
One agent per batch: `subagent_type` `bug-hunt:bug-hunter` (plugin) or `bug-hunter` (standalone), **always with
`model: config.models.hunter`**. If neither type is loaded, use `general-purpose` with that model and start the
prompt with "Your role and full instructions are in <paths.agents>/bug-hunter.md (ignore its frontmatter); read it
first and follow it".
Each prompt carries: `skill_dir`; profile path; spec path; `diff.base..diff.head` (or base + WORKTREE); working dir;
batch id, its CLOSED category list and its `catalogs`; `EVIDENCE` and `evidence.probes_dir`; `probe_dir_name` and the
file prefix `<batch>--`; budget (`hunter_minutes`, `hunter_tool_calls`); report language; DB coordinates (name, host,
port, user — password via the env file); app `base_url`, `isolated`, `auth` (storage_state path, credential env NAMES),
services; for web-ui/mobile batches the `design` block and `responsive` block. And: "write the YAML as you go; stop at
the first blocker; reuse committed probes/patterns first; you don't know how the code was built".

**Watchdog** (from the profile, never fixed numbers): an agent with no YAML after `no_progress_minutes`, or still
running at `hunter_watchdog_minutes`, is stopped (`TaskStop`) and relaunched once with half its categories. Verifiers
stop at `verifier_watchdog_minutes`. The whole run stops at `run_max_minutes`.

## 4. Verify (parallel, as each batch finishes)
For each finished batch launch `bug-hunt:bug-hunt-verifier` / `bug-hunt-verifier` (same fallback), **with
`model: config.models.verifier`**, passing: `skill_dir`, `EVIDENCE/hunt-<batch>.yaml`, spec, the diff range,
working dir, `EVIDENCE`, budget (`verifier_minutes`, `verifier_tool_calls`), language, DB / app / isolation / auth.
It checks every `confirmed` and `unproven` hypothesis **and up to 2 `refuted` ones** (a wrong "refuted" must not be
final). Never pass the hunter's message.

## 5. Consolidate and hand off
- Deduplicate: same defect reached by two batches (same file:line and cause) → one finding with both probes.
- Write `EVIDENCE/report.yaml` (findings + final verdict) and `EVIDENCE/report.md`: **Confirmed** (severity, title,
  repro, expected vs actual), **Needs human** (with the question), **Verify locally** (unproven), **Refuted** (one
  line each), **Overturned** (refutations the verifier found invalid: re-hunt them or verify locally), cost (minutes,
  agents). A refuted hypothesis whose probe, once fixed by the verifier, fails for a real reason comes back as
  CONFIRMED with `overturned: true` and is listed under Confirmed.
- Cleanup only after ALL agents finished: remove the `probe_dir_name` folders, the throwaway worktree, and run
  `database.drop` for the DB you created (probes stay in `evidence.probes_dir`).
- Reply with the confirmed table and the report path. Hand-off per `config.handoff`: `nybo-fix` → offer `/nybo-fix`
  with the probe as the red test; `plain` → offer a TDD fix starting from the probe. New traps are offered as
  candidates for the repo's conventions / gotchas; design deviations as candidates for the design docs.
- A user decision on a finding (e.g. "dismiss it") is recorded in `report.yaml` as `verdict: DISMISSED` with the
  reason and date.
- This skill never fixes code, commits, or changes the spec status.

## When to offer it (never auto-run)
After a build that is ready (or a PR ready for review) touching money, stock, tenancy, concurrency, permissions,
migrations, or a new responsive / mobile UI: offer in one line "run /bug-hunt <spec>?". Run only when asked.
