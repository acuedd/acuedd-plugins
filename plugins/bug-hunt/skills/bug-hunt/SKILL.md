---
name: bug-hunt
description: Adversarial bug hunt on an already-built change (a spec, a PR or a branch) using parallel hunter agents plus an independent verifier; only what a failing probe reproduces counts as a bug. Detects backend, web, responsive UI, PWA and mobile (React Native/Expo, Flutter, Capacitor, native) and picks attack categories from the diff and the repo's own rules. Never fixes code — hands proven bugs to a fix flow. Use for "/bug-hunt <spec>", "bug hunt <spec>", "haz bug hunt de <spec>", "busca bugs en el PR #N", "pasada adversarial sobre <spec>", "/bug-hunt --init". Works with or without nybo (--pr, --base/--head).
---

# bug-hunt

On-demand adversarial pass over a change that is already built. Core rule: **nothing is a bug unless a probe that
fails reproduces it**; a second agent that never saw the hunter's reasoning reruns it and decides.

`SKILL_DIR` = the folder that contains this SKILL.md (when installed as a plugin, `${CLAUDE_PLUGIN_ROOT}/skills/
bug-hunt`). Every path below is relative to it; never hardcode a home directory.

Arguments: `<spec>` (nybo spec name, a spec folder, or a spec file) | `--pr <n>` | `--base <ref> --head <ref>`.
Options: `--only backend,web,mobile`, `--categories a,b`, `--deep` (budgets × deep_multiplier), `--init`.

## Configuration (layered, all optional)
`SKILL_DIR/config/defaults.yaml` < `~/.config/bug-hunt/config.yaml` (person) < `<repo>/.bug-hunt.yaml` (team).
Keys: `language`, `budgets`, `models`, `rules_sources`, `responsive`, `mobile`, `db` (disposable DB bootstrap/drop
commands, prefix, name pattern, env file), `app` (healthcheck), `categories.disable/only`, `handoff`,
`evidence_dir`, `probe_dir_name`. The profile script resolves the merged values; agents get them in the prompt.

## /bug-hunt --init (set up a repo once)
1. `node SKILL_DIR/scripts/profile.js --init` prints a proposed `.bug-hunt.yaml` with detected values (stack,
   DB connection from the env file, a committed probe with `--bootstrap/--drop` if any, nybo healthcheck,
   viewports repeated in the repo rules) and `TODO` comments for unknowns.
2. Ask the user ONLY the TODOs (usually: how to create a disposable DB, and the local healthcheck URL).
3. Write `<repo>/.bug-hunt.yaml` and tell the user to commit it if the team should share it.

## 1. Profile (no agents, ≤ 2 minutes)
```bash
node SKILL_DIR/scripts/profile.js --spec <spec> [--pr N] [--base X --head Y] [--only ...] [--categories ...] [--deep] > "$TMP/profile.json"
```
`$TMP` = `mktemp -d` (never a hardcoded scratch path). Read: `config` (sources, language, models, budgets,
handoff), `spec` (adapter: nybo | nybo-archived | docs | folder | file | github-pr), `evidence_dir`, `diff`,
`packages`, `surfaces`, `responsive`, `mobile`, `environment` (database, app, probe dirs), `categories`,
`batches`, `warnings`. Resolve warnings (spec not found, empty diff, no gh access, no disposable DB) or ask
before continuing. Show the user 3–5 lines: surfaces, files, categories, batches, DB/app availability. Do not wait
unless the diff is empty or huge (> 150 code files: propose `--only`).

Report language: `config.language`; `auto` = the language the user is writing in.

## 2. Prepare (once per run)
- `RUN=$(date +%Y%m%d-%H%M)`; evidence at `<evidence_dir>/<RUN>/`. If `evidence_dir` is the non-spec default
  (`.bug-hunt`), add it to `.git/info/exclude`. Copy `profile.json` there.
- Add `**/<probe_dir_name>/` to `.git/info/exclude` if missing.
- The code under attack must be `diff.head`: if `git merge-base --is-ancestor <head> HEAD` fails, create a
  throwaway worktree (`git worktree add --detach "$TMP/wt" <head>`, symlink dependencies from the main checkout when
  the lockfile did not change) and give that path to the agents. Never switch the user's branch, never stash.
- **Trust check:** if `environment.config_changed_in_diff` is true, the change under attack edits the repo config
  that defines shell commands: show `database.bootstrap` / `database.drop` to the user and run them only after an
  explicit OK. Never run a repo command whose placeholders are null.
- Database (only if `environment.database.needed`): run `database.bootstrap` with `{name}` =
  `database.suggested_name`, `{host,port,user,source}` from `database.connection` (password from the env file,
  never printed). If there is no bootstrap command, DB hypotheses will be `unproven`; say so. Batches sharing the DB
  each seed their own tenant/ids.
- App: pass `environment.app` to web/HTTP batches only if `up` is true; never start it.

## 3. Hunt (parallel agents, one message, background)
One agent per batch. Agent type: `bug-hunter` (local install) or `bug-hunt:bug-hunter` (plugin). If neither is
loaded in this session, use `general-purpose` with `model` from config and start the prompt with "Your role and
full instructions are in <paths.agents>/bug-hunter.md (ignore its frontmatter); read it first and follow it".
`paths.agents` (from the profile) is `SKILL_DIR/agents` in a standalone install or the plugin's root `agents/`.
Each prompt carries: `skill_dir`, profile path, spec path, `base..head`, working dir, batch id + CLOSED category
list, evidence folder, probe folder name + the batch file prefix (`<batch>--`), budget (minutes/tool calls), report
language, DB coordinates (name/host/port/user; password via the env file) and app URL if available, and: "write
the YAML as you go; stop at the first blocker; reuse committed probes/patterns first; you don't know how the code
was built".

**Watchdog:** a batch with no YAML after 10 minutes, or still running at 20, is stopped (`TaskStop`) and relaunched
with half its categories. No run exceeds `budgets.run_max_minutes`.

## 4. Verify (parallel, as each batch finishes)
For a batch with `confirmed` or `unproven` hypotheses launch `bug-hunt-verifier` (same fallback rule) with:
`skill_dir`, its `hunt-<batch>.yaml`, spec, `base..head`, working dir, evidence, budget, language, DB/app. Never pass
the hunter's message.

## 5. Consolidate and hand off
- Deduplicate: two batches can reach the same defect by different paths (same file:line and cause) → one finding
  with both probes.
- Write `report.yaml` (finding + final verdict) and `report.md`: **Confirmed** (severity, title, repro, expected
  vs actual), **Needs human** (with the question), **Verify locally** (unproven), **Refuted** (one line each),
  cost (minutes, agents).
- Cleanup only after ALL agents finished: remove the probe folders, the throwaway worktree, and run
  `database.drop` for the DB you created (probes stay copied in `evidence/probes/`).
- Reply with the confirmed table and the report path. Hand-off per `config.handoff`: `nybo-fix` → offer
  `/nybo-fix` with the probe as the red test; `plain` → offer a TDD fix starting from the probe. New traps found
  are offered as candidates for the repo's conventions/gotchas.
- A user decision on a finding (e.g. "dismiss it") is recorded in `report.yaml` as `verdict: DISMISSED` with the
  reason and date.
- This skill never fixes code, commits, or changes the spec status.

## When to offer it (never auto-run)
After a build that is ready (or a PR ready for review) touching money, stock, tenancy, concurrency, permissions,
migrations, or a new responsive / mobile UI: offer in one line "run /bug-hunt <spec>?". Run only when asked.
