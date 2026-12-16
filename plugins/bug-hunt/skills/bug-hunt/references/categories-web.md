# Web frontend catalog

Next.js, React, Vue, Svelte, Angular, Astro and similar. Logic probes run with the repo's unit runner
(vitest/jest); UI probes run in a browser ONLY if the app is already up (see `probes.md`). Every hypothesis cites
the diff line or rule that motivates it.

## web-state-data
- Request races: a stale response overwriting a newer one (fast filter/tab/page changes), double submit, a button
  that is not disabled, optimistic updates that do not roll back on failure.
- Query/cache keys not invalidated after a mutation (list not refreshing), keys mixing tenant/user/branch, a
  previous user's data after switching sessions.
- Stored derived state that drifts (instead of computed); effects that mutate in `useEffect` and repeat
  (StrictMode, remount).
- Response normalisers: a new/unknown enum value falling back to a wrong default; an optional field the server
  really omits; `null` vs `undefined`.
- Network errors: 401/403/404/409/422/500 and timeouts — does the UI show something useful or hang / lie?

## web-forms
- Client vs server validation disagreeing (each accepting what the other rejects).
- Numbers/decimals/money: decimal separator, negatives, zero, empty vs 0, rounding when displaying vs sending.
- Dates: browser vs business timezone, empty date input, inverted ranges.
- Editing: "clearing" a field is not sent (PATCH keeps the old value); reset after saving; dirty state.
- Submit with Enter, double click, navigating away with a half-filled form.

## web-i18n
- Keys missing in one language, keys inside the wrong object, broken interpolation, plurals, logic depending on the
  language, number/date/currency formats per locale, much longer translations breaking layout.

## web-authz-routing
- A route reachable without the permission (only the button is hidden), redirect loops, deep links to a view that
  needs previous state, URL parameters pointing at another resource, module/plan gates.

## web-pwa-offline
- A service worker serving old code after a deploy, caching private responses, push without permission or with an
  expired subscription, offline behaviour.

## web-a11y-states
- Empty / loading / error / no-permission states of every new view; focus after opening/closing dialogs, keyboard
  navigation, input labels, contrast in dark mode, `aria-*` on custom components.

## web-responsive
See `categories-responsive.md`.
