# bug-hunt — adversarial bug hunting for Claude Code

`bug-hunt` attacks a change that is **already built** (a spec, a pull request or a branch) to find the bugs its own
tests did not anticipate. Parallel *hunter* agents form hypotheses from the diff, the spec and your repository's
rules, and try to prove each one with a **probe that fails**. An independent *verifier* agent — which never sees the
hunter's reasoning — reruns every probe and decides. **Nothing counts as a bug unless a failing probe reproduces
it.** The plugin never fixes code: it hands proven bugs to your fix flow with the probe as the red test.

> **Español:** `bug-hunt` busca bugs en un cambio ya construido (spec, PR o rama) con agentes cazadores en paralelo
> y un verificador independiente. Solo cuenta como bug lo que reproduce una sonda que falla. Detecta backend, web,
> UI responsive, PWA y apps móviles, y usa las reglas de tu repo. Nunca corrige código.

## Why

A build's verification confirms what the spec **anticipated** (its acceptance criteria and test cases). The serious
bugs usually live in what nobody wrote down: two concurrent requests on the same stock row, a cross-tenant join, a
dialog that overflows at 375 px, a deep link opened without a session. `bug-hunt` goes looking for exactly that,
time-boxed and with evidence.

## What it covers

The profile script detects the stack per package — monorepos and workspaces included (pnpm, turbo, Nx project executors, npm/yarn workspaces, any depth) — and classifies every changed file (tests and e2e specs, docs and generated files never count as code):

| Surface | Detected from | Attack categories |
|---|---|---|
| **Backend** | NestJS, Express, Fastify, Koa, Hono, tRPC, Django, FastAPI, Flask, Go, Rails, Spring, Ktor, ASP.NET | `concurrency`, `money-stock-invariants`, `tenancy-isolation`, `authz`, `http-contract`, `data-migrations`, `time-dates`, `idempotency`, `edge-inputs-errors` |
| **Web** | Next.js, React, Vue/Nuxt, Svelte/SvelteKit, Angular, Solid, Astro | `web-state-data`, `web-forms`, `web-i18n`, `web-authz-routing`, `web-pwa-offline` |
| **Web UI / responsive** | UI files in a web package; Tailwind v3/v4 breakpoints; CSS `@media` | `web-responsive`, `web-a11y-states` |
| **Design conformance** | UI changed and the repo declares design rules (contract, DESIGN.md, tokens, component library, `design.rules`) | `design-conformance` (tokens, scales, component library, contrast, contract fidelity) |
| **Mobile** | React Native/Expo, Flutter, Capacitor/Ionic (also attacked as web), native iOS/Android | `mobile-platform-layout`, `mobile-lifecycle-offline`, `mobile-permissions`, `mobile-navigation-deeplinks` |

A category is selected only when the changed **code** (tests and docs excluded) shows enough signals for it, or the
spec declares an invariant it protects. Categories are grouped into at most four parallel batches.

## Rules it uses

No rule file is required. If your repo has rules, they win over the defaults:

- Agent memory and rules: `.nybo/memory/`, `.claude/rules/`, `.cursor/rules/`, `.github/copilot-instructions.md`,
  `CLAUDE.md`, `AGENTS.md`, `docs/`, `z-docs/` (configurable with `rules_sources`).
- From them it extracts responsive rules (viewport widths, overflow, safe areas, touch targets) and adds widths your
  rules repeat to the viewport list. The full list of rule files is handed to the hunters (conventions, gotchas).
- **Design rules per repo** (`design:` in `.bug-hunt.yaml`): design docs, token files, component library, WCAG
  contrast thresholds, spacing/typography scales and free-text rules; nybo `/nybo-design` contracts
  (`design/DESIGN.md`, `design.spec.json`) are picked up automatically. Detected by default: `DESIGN.md`,
  `design/**`, `docs/design/**`, `*tokens*` files, shadcn/Radix/MUI/Ant/Chakra/Mantine/Vuetify/Angular Material/RN Paper.

### Defaults when the repo says nothing

| Setting | Default |
|---|---|
| Viewports | 320, 375, 768, 1024, 1440 px (+ widths repeated in your rules) |
| Minimum touch target | 44 px |
| Small mobile screens | 320×568 pt (iOS), 360×640 dp (Android) |
| Tailwind | v3/v4 default breakpoints (sm 640, md 768, lg 1024, xl 1280, 2xl 1536) |
| Budgets | hunter 15 min / 40 tool calls, verifier 10 min / 30 (`--deep` × 1.5 for both); watchdog = budget + 5 min |
| Contrast | 4.5:1 normal text, 3:1 large text (WCAG AA) |
| Models | hunters and verifier on `sonnet` |
| Disposable databases | prefix `drill_`, names `^[a-z0-9_]+$` |
| Report language | `auto` (the language you write in) |

## Safety rules

- Never edits production code, never commits or pushes.
- Databases: only a disposable one it creates (and drops) from your configured command; never writes to your
  development database, never resets, never runs non-idempotent seeds.
- No shell: every command runs with an argument array; refs, URLs and env values are validated. A change that edits
  `.bug-hunt.yaml` needs your explicit OK before its commands run.
- Never starts servers: HTTP and browser attacks run only if your app (and the services you list) answer their
  healthchecks. Unless `app.isolated: true`, those probes are read-only — the running app uses your dev database.
- Logs in only with what you configure: a Playwright `storageState` file or credential env var NAMES (values are never
  read into the profile, printed or written).
- Probes live in git-excluded `__bughunt__/` folders and are copied to the evidence folder.
- A finding that cannot be executed in your environment is reported as "verify locally", never as confirmed.

## Install

```text
/plugin marketplace add acuedd/acuedd-plugins
/plugin install bug-hunt@acuedd-plugins
```

Requirements: Claude Code with subagents, `git`, `node` ≥ 18. Optional: `gh` (pull requests), Playwright (browser
checks), a local database with a way to clone it (DB probes), [nybo](https://github.com/nybblegroup/nybo-cli) (spec
lookup and `/nybo-fix` hand-off).

## Usage

```text
/bug-hunt <spec>                 # nybo spec name, a spec folder or a spec file
/bug-hunt --pr 1234              # a pull request (open or merged)
/bug-hunt --base main --head feature/x
/bug-hunt --base main --worktree   # include uncommitted changes
/bug-hunt <spec> --only web      # restrict surfaces: backend, web, mobile
/bug-hunt <spec> --categories concurrency,authz
/bug-hunt <spec> --deep          # 1.5× budgets
/bug-hunt --init                 # propose a .bug-hunt.yaml for this repo
```

Natural language works too: "bug hunt <spec>", "busca bugs en el PR #123".

## Configuration (optional, layered)

`defaults` < `~/.config/bug-hunt/config.yaml` (you) < `<repo>/.bug-hunt.yaml` (your team). Run `/bug-hunt --init`
to get a proposal with what it detects (stack, workspaces, dev port, Playwright baseURL / storageState / setup
project / credential env names, docker-compose services, Nest Swagger or health route, the newest probe with
`--bootstrap/--drop`, design docs, tokens and component library) and `TODO`s for the rest. With an existing config it
only proposes the keys you are missing — it never overwrites the file.

```yaml
language: es
db:
  bootstrap: "PROBE_DB_NAME={name} PROBE_DB_PORT={port} PROBE_SOURCE_DB={source} pnpm run probe:clone -- --bootstrap"
  drop: "PROBE_DB_NAME={name} PROBE_DB_PORT={port} pnpm run probe:clone -- --drop"
  env_from: ".env"
app:
  healthcheck: "http://localhost:3000/login"
  base_url: "http://localhost:3000"
  isolated: false                       # true only if the running app uses the disposable DB
  services:
    - name: api
      healthcheck: "http://localhost:7101/docs"
  auth:
    storage_state: "e2e/.auth/user.json"
    setup_command: "npx playwright test --project=setup"
    credential_env: [E2E_EMAIL, E2E_PASSWORD]
design:
  contrast_min: 4.5
  component_library: "shadcn/ui (src/components/ui)"
  rules:
    - "Buttons use <Button> from src/components/ui, never a raw <button>"
responsive:
  viewports: [320, 375, 390, 430, 768, 1024, 1440]
categories:
  disable: [time-dates]
handoff: auto          # auto | nybo-fix | plain
```

All keys: see [`config/defaults.yaml`](plugins/bug-hunt/skills/bug-hunt/config/defaults.yaml).

## Output

Evidence goes to the spec's `evidence/bug-hunt/<run>/` (nybo) or `.bug-hunt/<run>/`, both git-excluded:

- `profile.json` — what was detected and why each category was chosen.
- `hunt-<batch>.yaml` — every hypothesis: confirmed / refuted / unproven / blocked, with the probe and `repro` command.
- `verify-<batch>.yaml` — the verifier's verdict: CONFIRMED / REJECTED / NEEDS-HUMAN (and OVERTURNED for refuted
  hypotheses it re-checked and found wrong), with reachability.
- `report.md` / `report.yaml` — confirmed bugs, questions for you, things to verify locally, refuted hypotheses.
- `probes/` — every probe, ready to become the red test of a fix.

### Example (real run, anonymised)

A fix to a weighted-average cost engine (8 files, 4 of code). Two batches (money/stock + tenancy; dates + edges),
4 agents, ~12 minutes, one disposable database cloned and dropped.

- Confirmed: 0.
- Needs human: both batches independently found the same edge — re-entering stock divides by
  *consolidated stock + quantity* without a guard, so a consolidated stock of exactly `-qty` yields ±Infinity. The
  verifier traced every write path and showed it is only reachable with legacy negative stock rows; the user
  confirmed there are none in production and the finding was dismissed.
- Refuted: negative averages with consolidated stock of −2/−3; tenant isolation of a new diagnostic query
  (proven on the disposable DB with two seeded tenants); date handling (no date logic in the diff).

## Development

```bash
node --test plugins/bug-hunt/skills/bug-hunt/scripts/test/profile.test.js   # 37 tests: stacks, monorepos, Nx, diff
                                                                            # selection, config errors, design, auth,
                                                                            # services, --init, shell-injection payloads
claude plugin validate .
```

## License

See [LICENSE](LICENSE).
