# Design conformance catalog (web UI and mobile)

Attacks the gap between the UI the diff ships and the design rules the REPO declares. The profile's `design` block
lists them; nothing here is invented — if the repo declares no rule for something, that attack does not apply.

## Where the rules come from (in priority order)
1. `design.contract`: a per-feature design contract (e.g. nybo `/nybo-design` output: `design/DESIGN.md`,
   `design/design.spec.json`, `design/reference.png`). It is the most specific source: measured values win.
2. `design.rules`: free-text rules from `.bug-hunt.yaml` (e.g. "buttons use <Button> from src/components/ui").
3. `design.sources`: design docs (DESIGN.md, design/**, docs/design/**).
4. `design.tokens`: token files (CSS variables, JSON/TS tokens) — the allowed values for colour, spacing, radius, type.
5. `design.component_library`: the component library in use (shadcn/ui, Radix, MUI, Ant Design, Chakra, Mantine,
   Vuetify, Angular Material, React Native Paper, Tamagui…).
6. `design.contrast_min` / `contrast_large_min` (defaults 4.5 / 3, WCAG AA), `spacing_scale`, `typography_scale`.

## Attacks
- **Tokens:** hard-coded colours, spacing, radius, shadows or font sizes in the diff where a token exists (raw `#hex`,
  `px` values, arbitrary Tailwind values like `w-[437px]`, inline styles). Cite the token that should have been used.
- **Scales:** spacing or type sizes outside `spacing_scale` / `typography_scale` (or outside the token set).
- **Component library:** raw elements or ad-hoc components where the library provides one (`<button>` vs `<Button>`,
  custom dialogs instead of the library's Dialog, custom selects), or library components used against their documented
  variants.
- **Contrast:** text/background pairs below `contrast_min` (normal text) or `contrast_large_min` (≥ 24 px, or ≥ 18.66 px
  bold), including disabled, placeholder, focus-ring and dark-mode states. Compute the ratio from the resolved colours.
- **Contract fidelity:** when a design contract exists, measured values (sizes, gaps, colours, typography, layout order)
  that differ from it, per viewport.
- **States the design defines:** hover / focus / active / disabled / error / empty / loading variants that the design
  docs or contract specify but the diff omits.
- **Theming:** components that ignore the theme (light/dark, tenant themes) by reading fixed values.

## How to test
- **Static (always possible):** grep the diff for raw values and compare with the token files; compute contrast ratios
  from token values; check imports against the component library. A static finding needs the concrete value, the rule
  it breaks (file:line) and the expected token/component. It can be `confirmed` when the violation is in the code
  itself (no runtime needed), e.g. a raw `#777` on `#fff` (4.48:1) where 4.5 is required.
- **Runtime (app up):** measure computed styles with Playwright (`getComputedStyle`, bounding boxes) per viewport;
  screenshot next to the contract's reference if there is one. Read-only navigation (respect `isolated`).
