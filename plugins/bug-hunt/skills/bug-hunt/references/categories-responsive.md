# Responsive catalog (web)

Design tokens, component library and contrast are attacked in `categories-design.md` (category
`design-conformance`); this catalog is about layout across viewports.

## Where the rules come from (in priority order)
1. `profile.responsive.rules`: lines from the repo's own rules (`rules_sources` in the config: agent memory,
   `.claude/rules/`, `.cursor/rules/`, `CLAUDE.md`/`AGENTS.md`, copilot instructions, docs) that mention viewports,
   overflow, truncation, breakpoints, safe areas or touch targets. They are the PROJECT's rules and override the
   generic ones below. Cite them by file:line.
2. `profile.responsive.tailwindScreens` and `cssBreakpoints`: the real breakpoints in CSS (Tailwind v3 config or v4
   `@theme`, plain `@media`).
3. `profile.responsive.viewports`: the config viewports (default 320/375/768/1024/1440) plus widths the repo rules
   repeat. `min_touch_target_px` defaults to 44.

## Attacks
- Every view/dialog the diff touches, at every viewport: horizontal document scroll
  (`document.documentElement.scrollWidth > innerWidth`), elements outside the viewport, truncated text hiding needed
  information, unreadable tables (last columns off-screen), overlapping buttons.
- Dialogs and menus: measured width (not just "does not overflow"), content that does not scroll, actions pushed
  off-screen by the virtual keyboard (mobile web height shrinks), fixed elements covering content.
- Touch targets smaller than `min_touch_target_px` on mobile viewports; hover-only information or actions.
- Media without dimensions (layout shift), long text / unicode / big numbers in narrow cells, longer languages.
- Orientation change and widths right at the breakpoints (e.g. 767/768, 1023/1024).
- Print output if the view has a printed version.

## How to test
- App up and Playwright (or the agent's browser) available: log in with the profile's `auth.storage_state` if the view
  needs a session, open the view from the screen that opens it (no test harness shortcuts, read-only unless
  `isolated`), measure with `page.evaluate`, save a screenshot per viewport in the evidence folder.
- App not up: only "static" findings (CSS/classes that guarantee the defect, e.g. a fixed width larger than the
  smallest viewport). A static finding needs the concrete calculation; without it, it is `unproven`.
