# Probes: how to prove a hypothesis

A hypothesis becomes a finding only with a **probe that fails for the reason the hypothesis states**. The probe
asserts the CORRECT behaviour (what the spec, the invariant or the cited convention requires); if it fails, there
is a bug. A probe that passes refutes the hypothesis (report it as `refuted`, never drop it silently).

## Hard rules
1. **No production code.** Hunters never fix; they only write probes.
2. **Isolation:** probes live in a folder named `probe_dir_name` (default `__bughunt__`) next to the code under test,
   so the repo's runner and relative imports work (`../file` from inside it). No sub-folders (they change import
   depth). Batches run in parallel and share the folder, so every file carries its batch prefix:
   `<batch>--<category>-<hypothesis>.bughunt.spec.<ext>` (or `_bughunt_test.go`, `_bughunt_test.dart`, etc. per
   runner); verifiers use `verify-<batch>--…`. The orchestrator already git-excludes `**/<probe_dir_name>/`.
3. **Databases:** only the disposable database the orchestrator created (name matches `db.name_pattern` and starts
   with `db.disposable_prefix`). Never write to the development database, never `reset`, never run non-idempotent
   seeds. If the repo has committed probes (`environment.probeDirs`), reuse their pattern (runner, helpers, tenant
   seeding, cleanup) before inventing one. When several batches share the DB, each seeds its own tenant / id range.
4. **Servers:** nothing is started or restarted. HTTP/browser probes only if `environment.app.up` is true (and the
   services the flow needs are up). Otherwise the hypothesis is `unproven` with the reason, and you try to prove the
   same rule one level lower (handler / service / pure function).
5. **Isolation:** unless `environment.app.isolated` is true, the running app writes to the developer's database, so
   HTTP and browser probes are **read-only**: GET requests, navigation, measuring, screenshots. No POST/PUT/PATCH/
   DELETE and no form submit that persists. Write scenarios run against the disposable DB at handler/service level.
6. **Auth:** log in only through what the profile gives: the Playwright `storage_state` file, or credentials read from
   the env var NAMES in `auth.credential_env` / `auth.api_token_env` inside the probe (`process.env.X`). Never print,
   log, screenshot or copy credential values; never hardcode them in a probe.
7. **Bounded:** every command has a timeout; never the full suite; target the probe file. In zsh pass file lists via
   `xargs`.
8. **Reproducible:** a finding stores the exact command (`repro`) the verifier will rerun, and expected vs actual
   with concrete values.

## By surface
| Surface | Preferred level | Typical tooling |
|---|---|---|
| Backend logic | pure function / domain entity | jest, vitest, pytest, go test, junit, rspec |
| Backend + DB | handler/service against the disposable DB | the repo's probe runner, or a test wired to that DB |
| Backend HTTP | real route (app already up) or the repo's e2e harness | curl, supertest, httpx |
| Concurrency | N parallel promises/threads with jitter + a sequential control run | same as above |
| Web logic | hook / service / normaliser | vitest/jest (+ testing-library if present) |
| Web UI / responsive | browser on the running app, per viewport | Playwright (`setViewportSize`, `page.evaluate`), screenshots |
| Mobile logic | pure function / state | jest (RN), flutter_test, XCTest, JUnit |
| Mobile UI | simulator already running, or static with a calculation | detox / maestro / integration_test if present; else `unproven` |

## Static (cannot execute)
Only when a probe is impossible here (no DB, app or simulator). It needs the full reasoning with concrete values and
file:line; its best verdict is `unproven` ("verify locally"), never confirmed.

## Cleanup
When done, the hunter copies each probe to the probes folder (`EVIDENCE/probes/`) and deletes ONLY its own `<batch>--*` files (never
the probe folder: another batch may still be running). The orchestrator removes the folders after all agents
finish, and drops the disposable DB with `db.drop`.
