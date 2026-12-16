#!/usr/bin/env node
// bug-hunt — deterministic target profile. Read-only: prints JSON (or, with --init, a proposed .bug-hunt.yaml).
//
// Usage:
//   node profile.js [--spec <name|path>] [--pr <n>] [--base <ref> --head <ref>]
//                   [--only backend,web,mobile] [--categories a,b] [--deep] [--repo <dir>]
//                   [--user-config <file>] [--no-network] [--init]
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadConfig, readEnv } = require('./lib/config');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const flag = (k) => args.includes(`--${k}`);
const skillDir = path.resolve(__dirname, '..');
const startDir = opt('repo') ? path.resolve(opt('repo')) : process.cwd();
// No shell anywhere: every external command runs with execFileSync and an argument array, so values coming
// from config files, spec metadata, PR data or CLI flags can never be interpreted as shell syntax.
const run = (cmd, argv, cwd) => { try { return execFileSync(cmd, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 }).trim(); } catch { return ''; } };
const root = run('git', ['rev-parse', '--show-toplevel'], startDir) || startDir;
const git = (...a) => run('git', a, root);
// A ref we accept from outside: no leading dash (option injection), no whitespace/control chars, git-valid.
const safeRef = (r) => typeof r === 'string' && /^[A-Za-z0-9._\/@{}~^-]+$/.test(r) && !r.startsWith('-') && !r.includes('..');
const refExists = (r) => safeRef(r) && !!git('rev-parse', '--verify', '-q', '--end-of-options', `${r}^{commit}`);
const network = !flag('no-network');
const exists = (p) => fs.existsSync(path.join(root, p));
const read = (p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return ''; } };
const warnings = [];

const { config: cfg, sources: configSources, repoConfigPath } = loadConfig({ skillDir, repoRoot: root, userConfigPath: opt('user-config') });
const deep = flag('deep');
const mult = deep ? Number(cfg.budgets.deep_multiplier || 1.5) : 1;
const budgets = {
  hunter_minutes: Math.round(cfg.budgets.hunter_minutes * mult), hunter_tool_calls: Math.round(cfg.budgets.hunter_tool_calls * mult),
  verifier_minutes: cfg.budgets.verifier_minutes, verifier_tool_calls: cfg.budgets.verifier_tool_calls,
  run_max_minutes: Math.round(cfg.budgets.run_max_minutes * mult), max_batches: cfg.budgets.max_batches,
};

// ---------- 1. Spec adapters ----------
const hasNybo = exists('.nybo');
let spec = null;
const specArg = opt('spec');
if (specArg) {
  const cands = [['path', specArg], ['nybo', `.nybo/plans/${specArg}`], ['nybo-archived', `.nybo/archived/${specArg}`], ['docs', `docs/${specArg}`]];
  const hit = cands.find(([, c]) => exists(c) && fs.statSync(path.join(root, c)).isDirectory());
  const fileHit = !hit && exists(specArg) && fs.statSync(path.join(root, specArg)).isFile() ? specArg : null;
  if (hit) {
    const [kind, dir] = hit;
    const st = read(`${dir}/status.yaml`);
    const field = (k) => { const m = st.match(new RegExp(`^${k}:\\s*['"]?([^'"\\n]+)`, 'm')); return m ? m[1].trim() : null; };
    const specMd = ['spec.md', 'spec/spec.md', 'spec/requirement.md', 'requirement.md', 'SUMMARY.md', 'README.md'].map((f) => `${dir}/${f}`).find(exists);
    const isNybo = dir.startsWith('.nybo/') || !!st;
    spec = {
      adapter: kind === 'path' ? (dir.includes('.nybo/') ? 'nybo' : 'folder') : kind, name: path.basename(dir), dir, specMd,
      status: field('status'), branch: field('branch'),
      pr_number: field('pr_number') || ((field('pr_url') || '').match(/\/pull\/(\d+)/) || [])[1] || null,
      evidence_dir: isNybo ? `${dir}/evidence/bug-hunt` : null,
    };
  } else if (fileHit) {
    spec = { adapter: 'file', name: path.basename(fileHit).replace(/\.[^.]+$/, ''), dir: path.dirname(fileHit), specMd: fileHit, evidence_dir: null };
  } else warnings.push(`spec "${specArg}" not found (looked in: the path, .nybo/plans, .nybo/archived, docs/)`);
}
const prNum = opt('pr') || (spec && spec.pr_number);
if (!spec && opt('pr')) spec = { adapter: 'github-pr', name: `pr-${prNum}`, dir: null, specMd: null, pr_number: prNum, evidence_dir: null };

// ---------- 2. Diff ----------
let base = opt('base'); let head = opt('head'); let diffSource = 'args';
if ((!base || !head) && prNum && network) {
  const j = /^\d+$/.test(String(prNum)) ? run('gh', ['pr', 'view', String(prNum), '--json', 'state,mergeCommit,baseRefName,headRefName,headRefOid,body'], root) : '';
  if (j) {
    const pr = JSON.parse(j);
    if (spec && spec.adapter === 'github-pr') spec.pr_body = (pr.body || '').slice(0, 20000);
    if (pr.state === 'MERGED' && pr.mergeCommit) {
      const mc = pr.mergeCommit.oid;
      if (!/^[0-9a-f]{7,64}$/.test(mc)) throw new Error('unexpected merge commit id from gh');
      if (!git('cat-file', '-t', mc)) git('fetch', '-q', 'origin', mc);
      const parents = git('rev-list', '--parents', '-n', '1', mc).split(' ');
      if (parents.length > 2) { head = head || parents[2]; base = base || git('merge-base', parents[1], parents[2]); }
      else { head = head || mc; base = base || `${mc}^`; }
      diffSource = `PR #${prNum} (merged ${mc.slice(0, 9)})`;
    } else {
      // Branch names from a fork are attacker-controlled: only used as validated refs, never in a shell.
      if (safeRef(pr.baseRefName)) git('fetch', '-q', 'origin', '--end-of-options', pr.baseRefName);
      if (/^[0-9a-f]{7,64}$/.test(pr.headRefOid) && !git('cat-file', '-t', pr.headRefOid)) git('fetch', '-q', 'origin', `pull/${prNum}/head`);
      head = head || pr.headRefOid;
      base = base || (safeRef(pr.baseRefName) ? git('merge-base', `origin/${pr.baseRefName}`, pr.headRefOid) : '');
      diffSource = `PR #${prNum} (${pr.state.toLowerCase()})`;
    }
  } else warnings.push(`gh could not read PR #${prNum} (no access or not authenticated)`);
}
const defBranch = () => ['origin/develop', 'origin/main', 'origin/master', 'develop', 'main', 'master'].find(refExists);
if ((!base || !head) && spec && spec.branch) {
  if (!safeRef(spec.branch)) warnings.push(`spec branch "${String(spec.branch).slice(0, 80)}" is not a valid ref; ignored`);
  const b = !safeRef(spec.branch) ? null : refExists(spec.branch) ? spec.branch : (refExists(`origin/${spec.branch}`) ? `origin/${spec.branch}` : null);
  const d = defBranch();
  if (b && d) { head = head || b; base = base || git('merge-base', d, b); diffSource = `branch ${b} vs ${d}`; }
}
if (!base || !head) {
  const d = defBranch();
  head = head || 'HEAD'; base = base || (d ? git('merge-base', d, 'HEAD') : '') || 'HEAD~1';
  if (diffSource === 'args') diffSource = opt('base') ? `args ${base}..${head}` : `HEAD vs ${d || 'HEAD~1'} (no spec/PR)`;
}
for (const [k, v] of [['base', base], ['head', head]]) if (!safeRef(v)) { warnings.push(`--${k} "${String(v).slice(0, 80)}" is not a valid ref; diff skipped`); base = head = null; }
const changed = base && head ? git('diff', '--name-only', '--end-of-options', base, head).split('\n').filter(Boolean) : [];
const diffText = base && head ? git('diff', '--end-of-options', base, head, '--', '.', ':(exclude)*.lock', ':(exclude)*lock.json', ':(exclude)*.snap') : '';
if (!changed.length) warnings.push('empty diff: check --base/--head or the spec branch/PR');

// ---------- 3. Packages and surfaces ----------
const pkgFiles = git('ls-files', '-co', '--exclude-standard', '--', '*package.json', 'pubspec.yaml', '*/pubspec.yaml', 'pyproject.toml', '*/pyproject.toml', 'requirements*.txt', 'go.mod', '*/go.mod', 'Gemfile', 'pom.xml', 'build.gradle*', '*/build.gradle*', '*.csproj', 'capacitor.config.*', 'app.json')
  .split('\n').filter((f) => f && !f.includes('node_modules') && f.split('/').length <= 4);
const has = (deps, re) => Object.keys(deps).some((d) => re.test(d));
const packages = [];
for (const f of pkgFiles) {
  const dir = path.dirname(f) === '.' ? '' : path.dirname(f);
  const t = read(f); const kinds = new Set(); const tools = new Set(); const fw = new Set();
  if (f.endsWith('package.json')) {
    let p = {}; try { p = JSON.parse(t); } catch { continue; }
    const deps = { ...p.dependencies, ...p.devDependencies, ...p.peerDependencies };
    if (has(deps, /^@nestjs\/core$|^express$|^fastify$|^koa$|^@hapi\/hapi$|^hono$|^@trpc\/server$/)) kinds.add('backend');
    if (has(deps, /^typeorm$|^prisma$|^@prisma\/client$|^sequelize$|^mongoose$|^knex$|^drizzle-orm$|^mysql2$|^pg$/)) fw.add('db');
    if (has(deps, /^next$|^react-dom$|^vue$|^nuxt$|^svelte$|^@sveltejs\/kit$|^@angular\/core$|^solid-js$|^astro$/)) kinds.add('web');
    if (has(deps, /^react-native$|^expo$/)) { kinds.add('mobile'); fw.add('react-native'); }
    if (has(deps, /^@capacitor\/core$|^@ionic\//)) { kinds.add('mobile'); fw.add('hybrid'); }
    if (has(deps, /^next-pwa$|^@ducanh2912\/next-pwa$|^workbox-|^vite-plugin-pwa$/)) fw.add('pwa');
    if (has(deps, /^tailwindcss$/)) fw.add('tailwind');
    ['next', 'react-dom', 'vue', '@angular/core', '@nestjs/core', 'express', 'expo', 'react-native', 'typeorm', 'prisma', '@capacitor/core'].forEach((d) => deps[d] && fw.add(d));
    if (deps.jest || p.jest || deps['jest-expo']) tools.add('jest');
    if (deps.vitest) tools.add('vitest');
    if (deps['@playwright/test'] || deps.playwright) tools.add('playwright');
    if (deps.cypress) tools.add('cypress');
    if (has(deps, /^@testing-library\//)) tools.add('testing-library');
    if (deps.detox) tools.add('detox');
    if (deps.supertest) tools.add('supertest');
  } else if (f.endsWith('pubspec.yaml')) {
    if (/\bflutter\s*:/.test(t)) { kinds.add('mobile'); fw.add('flutter'); tools.add('flutter_test'); }
  } else if (/pyproject|requirements/.test(f)) {
    if (/django|fastapi|flask|starlette/i.test(t)) kinds.add('backend');
    if (/pytest/i.test(t)) tools.add('pytest');
    if (/sqlalchemy|django|psycopg|pymysql/i.test(t)) fw.add('db');
  } else if (f.endsWith('go.mod')) { kinds.add('backend'); tools.add('go test'); if (/gorm|sqlx|pgx|database\/sql/.test(t)) fw.add('db'); }
  else if (f === 'Gemfile') { if (/rails|sinatra/.test(t)) kinds.add('backend'); tools.add(/rspec/.test(t) ? 'rspec' : 'minitest'); }
  else if (/pom.xml|build.gradle/.test(f)) {
    if (/spring-boot|ktor|micronaut|quarkus/.test(t)) kinds.add('backend');
    if (/com\.android\.(application|library)/.test(t)) { kinds.add('mobile'); fw.add('android'); }
    tools.add('junit');
  } else if (f.endsWith('.csproj') && /Microsoft\.AspNetCore|Sdk\.Web/.test(t)) { kinds.add('backend'); tools.add('dotnet test'); }
  else if (/capacitor\.config/.test(f)) { kinds.add('mobile'); fw.add('hybrid'); }
  else if (f.endsWith('app.json') && /"expo"\s*:/.test(t)) { kinds.add('mobile'); fw.add('expo'); }
  if (kinds.size || tools.size || fw.size) packages.push({ dir, manifest: f, kinds: [...kinds], frameworks: [...fw], tools: [...tools] });
}
if (git('ls-files', '-co', '--exclude-standard', '--', '*.xcodeproj/project.pbxproj')) packages.push({ dir: 'ios', manifest: 'xcodeproj', kinds: ['mobile'], frameworks: ['ios'], tools: ['xctest'] });

// Merge kinds of all packages that share a dir (package.json + capacitor.config in the same folder, etc.).
const kindsByDir = new Map();
for (const p of packages) kindsByDir.set(p.dir, new Set([...(kindsByDir.get(p.dir) || []), ...p.kinds]));
const kindsOf = (f) => {
  const dirs = [...kindsByDir.keys()].filter((d) => !d || f.startsWith(d + '/')).sort((a, b) => b.length - a.length);
  return dirs.length ? [...kindsByDir.get(dirs[0])] : [];
};
const UI = /\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html|dart|swift|kt|xml)$/;
const surfaces = { backend: [], web: [], mobile: [], shared: [], other: [] };
for (const f of changed) {
  const kinds = kindsOf(f);
  if (/^(ios|android)\//.test(f) || /\.(dart|swift|kt)$/.test(f) || (kinds.includes('mobile') && !kinds.includes('web') && /\.(tsx|jsx|ts|js)$/.test(f))) surfaces.mobile.push(f);
  else if (kinds.includes('web') && (UI.test(f) || /(app|pages|components|hooks|lib|src|store|locales)\//.test(f))) surfaces.web.push(f);
  else if (kinds.includes('backend') || /(controllers?|handlers?|services?|entities|migrations|repositories|dto)\b/i.test(f)) surfaces.backend.push(f);
  else if (/\.(ts|js|py|go|rb|java|cs)$/.test(f)) surfaces.shared.push(f);
  else surfaces.other.push(f);
}
// Hybrid apps (Capacitor/Ionic) ship the web UI on phones: attack both surfaces.
const hybrid = packages.some((p) => p.frameworks.includes('hybrid'));
if (hybrid && surfaces.web.length && !surfaces.mobile.length) surfaces.mobile.push(...surfaces.web.filter((f) => UI.test(f)));
const webUiChanged = surfaces.web.filter((f) => UI.test(f));

// ---------- 4. Repo rules (responsive / mobile) ----------
const ruleFiles = [...new Set((cfg.rules_sources || []).filter((g) => typeof g === 'string' && g && !g.startsWith('-')).flatMap((g) => git('ls-files', '-co', '--exclude-standard', '--', `:(glob)${g}`).split('\n').filter(Boolean)))];
const VIEWPORT = /\b(2[89]\d|3[0-9]\d|4[0-3]\d|7[0-9]\d|8[0-3]\d|10[0-9]\d|12[0-9]\d|1[34][0-9]\d|19[0-9]\d)\s?px\b/g;
// Words that mean layout / responsive (not API words like "truncated" fields).
const RESP_WORDS = /\b(responsive|viewport|mobile[- ]first|breakpoint|media quer|desbord\w*|overflow-x|horizontal scroll|scroll horizontal|safe[- ]area|notch|touch target|tap target|objetivo t[aá]ctil|landscape|orientaci[oó]n horizontal|font scal\w*|dynamic type|text-overflow|ellipsis|texto truncado|se trunca)/i;
const responsiveRules = []; const viewportsSeen = new Map();
for (const f of ruleFiles) {
  const t = read(f); if (!t || t.length > 2000000) continue;
  t.split('\n').forEach((l, i) => {
    const vps = l.match(VIEWPORT) || [];
    const layoutContext = RESP_WORDS.test(l) || /\b(ancho|width|pantalla|screen|vista|móvil|mobile|tablet|navegador|browser)\b/i.test(l);
    if (vps.length && !layoutContext) return; // "320 px WebP thumbnail" is not a viewport rule
    if (vps.length || RESP_WORDS.test(l)) {
      vps.forEach((v) => { const n = parseInt(v, 10); viewportsSeen.set(n, (viewportsSeen.get(n) || 0) + 1); });
      if (responsiveRules.length < 60) responsiveRules.push({ file: f, line: i + 1, text: l.trim().slice(0, 220) });
    }
  });
}
let tailwindScreens = null;
const twCfg = git('ls-files', '-co', '--exclude-standard', '--', 'tailwind.config.*', '*/tailwind.config.*').split('\n')[0];
if (twCfg) { const m = read(twCfg).match(/screens\s*:\s*\{([\s\S]*?)\}/); tailwindScreens = m ? m[1].replace(/\s+/g, ' ').trim() : 'v3 defaults (sm 640, md 768, lg 1024, xl 1280, 2xl 1536)'; }
else if (packages.some((p) => p.frameworks.includes('tailwind'))) {
  const v4 = git('grep', '-h', '-E', '-e', '--breakpoint-[a-z0-9]+:', '--', '*.css').split('\n').slice(0, 10).join(' ').replace(/\s+/g, ' ').trim();
  tailwindScreens = v4 ? `v4 @theme: ${v4}` : 'v4 defaults (sm 640, md 768, lg 1024, xl 1280, 2xl 1536)';
}
const cssBreakpoints = [...new Set((git('grep', '-h', '-o', '-E', '-e', '@media[^{]*\\(m(in|ax)-width:\\s*[0-9]+px', '--', '*.css', '*.scss', '*.tsx', '*.vue').split('\n').slice(0, 400).join('\n').match(/[0-9]+px/g) || []))].slice(0, 20);
const minMentions = cfg.responsive.rule_viewport_min_mentions || 2;
const viewports = [...new Set([...(cfg.responsive.viewports || []), ...[...viewportsSeen.entries()].filter(([, c]) => c >= minMentions).map(([v]) => v)])].sort((a, b) => a - b);

// ---------- 5. Categories ----------
const TESTISH = /(\.spec\.|\.test\.|__tests__|\/test\/|\/tests\/|_test\.|\.md$|\.snap$|CHANGELOG)/i;
let curFile = ''; const codeLines = [];
for (const l of diffText.split('\n')) {
  if (l.startsWith('diff --git ')) { curFile = l.split(' b/')[1] || ''; continue; }
  if (TESTISH.test(curFile)) continue;
  if ((l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---')) codeLines.push(l.slice(1));
}
const lc = (s) => s.toLowerCase();
const corpus = lc(changed.filter((f) => !TESTISH.test(f)).join('\n') + '\n' + codeLines.join('\n'));
const specText = lc((spec && spec.specMd ? read(spec.specMd) : '') + (spec && spec.pr_body ? spec.pr_body : '')).slice(0, 100000);
const MIN = 3;
const hits = (re) => { const n = (corpus.match(re) || []).length; return n >= MIN ? n : 0; };
const specHits = (re) => (specText.match(re) || []).length;
const cats = [];
const add = (id, surface, reason) => { if (!cats.some((c) => c.id === id)) cats.push({ id, surface, reason }); };
const onlySurf = (opt('only') || '').split(',').filter(Boolean);
const want = (s) => !onlySurf.length || onlySurf.includes(s);

if (want('backend') && surfaces.backend.length + surfaces.shared.length) {
  const sig = {
    concurrency: hits(/transaction|queryrunner|for update|lock|mutex|semaphore|optimistic|version\b|concurren|race|cron|queue|bull|retry|saga|goroutine|asyncio|thread/g),
    money: hits(/amount|price|cost|cents|total|subtotal|tax|discount|invoice|payment|balance|currency|average|round\(|tofixed|decimal/g),
    stock: hits(/stock|inventory|kardex|onhand|on_hand|quantity|warehouse|bodega|reserve|lot\b/g),
    tenancy: hits(/tenant|partner_?id|organization_?id|org_?id|account_?id|workspace_?id|multi-tenant/g),
    auth: hits(/guard|permission|role|@roles|@permissions|auth|token|session|jwt|acl|policy|login_required|authorize/g),
    http: hits(/controller|@get|@post|@patch|@put|@delete|router\.|route|dto|endpoint|status code|httpexception|serializer|viewset|handlefunc/g),
    data: hits(/migration|entity|@column|schema|alter table|create table|index|foreign key|\.sql\b|models\.|prisma/g),
    time: hits(/date|timezone|tz\b|utc|dayjs|moment|luxon|cron|schedule|expires|ttl|period|datetime/g),
    idempotency: hits(/idempot|webhook|retry|dedup|unique|upsert|replay|cron|queue|outbox/g),
  };
  if (sig.concurrency) add('concurrency', 'backend', `${sig.concurrency} signals (transactions, locks, crons, queues)`);
  if (sig.money + sig.stock) add('money-stock-invariants', 'backend', `${sig.money} money / ${sig.stock} stock signals`);
  else if (specHits(/invariant|average|promedio|kardex|stock|money|dinero|balance|saldo/g) >= 5) add('money-stock-invariants', 'backend', 'the spec declares money/stock invariants');
  if (sig.tenancy) add('tenancy-isolation', 'backend', `${sig.tenancy} tenancy signals`);
  if (sig.auth) add('authz', 'backend', `${sig.auth} auth/permission signals`);
  if (sig.http) add('http-contract', 'backend', `${sig.http} route/DTO signals`);
  if (sig.data) add('data-migrations', 'backend', `${sig.data} schema/migration signals`);
  if (sig.time) add('time-dates', 'backend', `${sig.time} date/timezone signals`);
  if (sig.idempotency) add('idempotency', 'backend', `${sig.idempotency} retry/event signals`);
  add('edge-inputs-errors', 'backend', 'always: input edges, nulls, empties, errors, invalid states');
}
if (want('web') && surfaces.web.length) {
  add('web-state-data', 'web', `${surfaces.web.length} web files: state, cache, fetching, UI races`);
  if (hits(/form|input|validat|zod|yup|schema|onsubmit|register\(|useform|formik/g)) add('web-forms', 'web', 'forms / validation in the diff');
  if (hits(/locales?\/|i18n|t\(['"`]|intl|translation|usetranslation/g)) add('web-i18n', 'web', 'copy / i18n in the diff');
  if (hits(/permission|role|can[a-z]|hasrole|gate|guard|route|redirect|middleware/g)) add('web-authz-routing', 'web', 'UI permissions / routing in the diff');
  if (webUiChanged.length) {
    add('web-responsive', 'web-ui', `${webUiChanged.length} UI files; viewports ${viewports.join('/')}; ${responsiveRules.length} repo responsive rules`);
    add('web-a11y-states', 'web-ui', 'UI changed: empty/loading/error states, keyboard, focus, contrast');
  }
  if (packages.some((p) => p.frameworks.includes('pwa')) || hits(/service.?worker|manifest|serviceworker|push|offline/g)) add('web-pwa-offline', 'web', 'PWA / service worker / push');
}
if (want('mobile') && surfaces.mobile.length) {
  add('mobile-platform-layout', 'mobile', `${surfaces.mobile.length} mobile files: screen sizes, safe areas, keyboard, font scale, iOS vs Android`);
  add('mobile-lifecycle-offline', 'mobile', 'background/foreground, flaky network, retries, persisted state');
  if (hits(/permission|camera|location|notification|contacts|photos|bluetooth|microphone/g)) add('mobile-permissions', 'mobile', 'OS permissions in the diff');
  if (hits(/deep.?link|linking|universal link|navigation|navigate\(|router|gorouter|navigator/g)) add('mobile-navigation-deeplinks', 'mobile', 'navigation / deep links in the diff');
}
const onlyCats = [...new Set([...(opt('categories') || '').split(',').filter(Boolean), ...(cfg.categories.only || [])])];
const disabled = cfg.categories.disable || [];
const categories = cats.filter((c) => !disabled.includes(c.id) && (!onlyCats.length || onlyCats.includes(c.id)));

const batchesDef = [
  ['backend-data', ['concurrency', 'money-stock-invariants', 'tenancy-isolation', 'data-migrations', 'idempotency']],
  ['backend-api', ['authz', 'http-contract', 'time-dates', 'edge-inputs-errors']],
  ['web', ['web-state-data', 'web-forms', 'web-i18n', 'web-authz-routing', 'web-pwa-offline']],
  ['web-ui', ['web-responsive', 'web-a11y-states']],
  ['mobile', ['mobile-platform-layout', 'mobile-lifecycle-offline', 'mobile-permissions', 'mobile-navigation-deeplinks']],
];
const batches = batchesDef.map(([id, ids]) => ({ id, categories: categories.filter((c) => ids.includes(c.id)).map((c) => c.id) })).filter((b) => b.categories.length);
while (batches.length > budgets.max_batches) { const a = batches.pop(); batches[batches.length - 1].categories.push(...a.categories); batches[batches.length - 1].id += `+${a.id}`; }

// ---------- 6. Environment: database, app, handoff ----------
const env = readEnv(path.join(root, cfg.db.env_from || '.env'));
const url = env.DATABASE_URL || env.DB_URL || '';
const u = url.match(/^(\w+):\/\/([^:@/]+)(?::([^@/]*))?@([^:/]+)(?::(\d+))?\/([^?]+)/);
const conn = {
  host: env.DB_HOST || env.TYPEORM_HOST || env.MYSQL_HOST || env.PGHOST || (u && u[4]) || null,
  port: env.DB_PORT || env.TYPEORM_PORT || env.MYSQL_PORT || env.PGPORT || (u && u[5]) || null,
  user: env.DB_USER || env.DB_USERNAME || env.TYPEORM_USERNAME || env.MYSQL_USER || env.PGUSER || (u && u[2]) || null,
  password_set: !!(env.DB_PASSWORD || env.DB_PASS || env.TYPEORM_PASSWORD || env.MYSQL_PASSWORD || env.PGPASSWORD || (u && u[3])),
  source: env.DB_NAME || env.DB_DATABASE || env.TYPEORM_DATABASE || env.MYSQL_DATABASE || env.PGDATABASE || (u && u[6]) || null,
};
// A committed probe able to clone/drop a disposable DB (--bootstrap and --drop), used when the config gives none.
let detected = null;
if (!cfg.db.bootstrap) {
  let scripts = {}; try { scripts = JSON.parse(read('package.json')).scripts || {}; } catch { /* no package.json */ }
  const pm = exists('pnpm-lock.yaml') ? 'pnpm' : exists('yarn.lock') ? 'yarn' : 'npm';
  for (const [name, cmd] of Object.entries(scripts)) {
    const file = (cmd.match(/([\w./-]*probes?\/[\w.-]+\.(ts|js|cjs|mjs))/) || [])[1];
    if (!file) continue;
    const src = read(file);
    if (!/--bootstrap/.test(src) || !/--drop/.test(src)) continue;
    const nameVar = (src.match(/process\.env\.(\w*DB_NAME\w*)/) || [])[1] || 'PROBE_DB_NAME';
    const portVar = (src.match(/process\.env\.(\w*DB_PORT\w*)/) || [])[1];
    const srcVar = (src.match(/process\.env\.(\w*SOURCE_DB\w*)/) || [])[1];
    const vars = `${nameVar}={name}${portVar ? ` ${portVar}={port}` : ''}`;
    const run = `${pm} run ${name} --`;
    detected = { file, bootstrap: `${vars}${srcVar ? ` ${srcVar}={source}` : ''} ${run} --bootstrap`, drop: `${vars} ${run} --drop` };
    break;
  }
}
// Values substituted into the repo's bootstrap/drop command must be inert.
if (conn.port && !/^\d{1,5}$/.test(String(conn.port))) { warnings.push('DB port from the env file is not numeric; ignored'); conn.port = null; }
if (conn.source && !/^[A-Za-z0-9_$-]+$/.test(conn.source)) { warnings.push('source DB name from the env file has unsafe characters; ignored'); conn.source = null; }
if (conn.host && !/^[A-Za-z0-9_.:-]+$/.test(conn.host)) { warnings.push('DB host from the env file has unsafe characters; ignored'); conn.host = null; }
if (conn.user && !/^[A-Za-z0-9_.@-]+$/.test(conn.user)) { warnings.push('DB user from the env file has unsafe characters; ignored'); conn.user = null; }
const nameRe = new RegExp(cfg.db.name_pattern || '^[a-z0-9_]+$');
const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
const suggestedDbName = `${cfg.db.disposable_prefix || 'drill_'}bh_${runId}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
if (!nameRe.test(suggestedDbName)) warnings.push(`suggested db name "${suggestedDbName}" does not match db.name_pattern`);
const needsDb = categories.some((c) => ['concurrency', 'money-stock-invariants', 'tenancy-isolation', 'data-migrations', 'idempotency'].includes(c.id));
const database = {
  needed: needsDb, connection: conn, suggested_name: suggestedDbName, name_pattern: cfg.db.name_pattern,
  bootstrap: cfg.db.bootstrap || (detected && detected.bootstrap) || null,
  drop: cfg.db.drop || (detected && detected.drop) || null,
  bootstrap_source: cfg.db.bootstrap ? 'config' : detected ? `detected: ${detected.file}` : null,
};
if (needsDb && !database.bootstrap) warnings.push('database attacks selected but there is no way to create a disposable DB (set db.bootstrap in .bug-hunt.yaml); DB hypotheses will end up unproven');

const stackYaml = read('.nybo/foundation/stack.yaml');
const healthcheck = cfg.app.healthcheck || (stackYaml.match(/healthcheck:\s*['"]?([^\n'"]+)/) || [])[1] || null;
let appUp = null;
if (healthcheck && !/^https?:\/\/[^\s'"`\\]+$/.test(healthcheck)) warnings.push('app.healthcheck is not a plain http(s) URL; ignored');
else if (healthcheck && network) appUp = run('curl', ['-s', '-o', '/dev/null', '-m', '3', '-w', '%{http_code}', '--', healthcheck], root).startsWith('2');
// The repo config defines shell commands (db.bootstrap/drop). If the change under attack edits it, those commands
// come from the change itself: the orchestrator must show them and get the user's OK before running them.
const configChangedInDiff = changed.some((f) => /^(\.bug-hunt\.ya?ml|\.claude\/bug-hunt\.yaml)$/.test(f));
if (configChangedInDiff) warnings.push('the change under attack modifies the bug-hunt repo config: show db.bootstrap/db.drop to the user and get confirmation before running them');
const handoff = cfg.handoff === 'auto' ? (hasNybo ? 'nybo-fix' : 'plain') : cfg.handoff;
const probeDirs = [...new Set(git('ls-files').split('\n').filter((f) => /(^|\/)(probes?|drills?)\//.test(f)).map((f) => f.replace(/\/[^/]+$/, '')))].sort().slice(0, 5);

if (flag('init')) {
  // Proposed repo config: detected values filled in, unknowns as TODO comments.
  const kinds = [...new Set(packages.flatMap((p) => p.kinds))];
  const extraVp = viewports.filter((v) => !(cfg.responsive.viewports || []).includes(v));
  const q = (s) => JSON.stringify(s);
  const lines = [
    "# bug-hunt config for this repo (share it with the team). Every key is optional; defaults live in the skill's config/defaults.yaml.",
    `# Detected: ${kinds.join(', ') || 'no known stack'}${hasNybo ? ' + nybo' : ''}`,
    `language: ${cfg.language}`,
    '',
    'db:',
    `  disposable_prefix: ${q(cfg.db.disposable_prefix)}`,
    `  name_pattern: ${q(cfg.db.name_pattern)}`,
    database.bootstrap ? `  bootstrap: ${q(database.bootstrap)}` : '  bootstrap: ""   # TODO: command that clones the schema into {name}; empty = no DB probes',
    database.drop ? `  drop: ${q(database.drop)}` : '  drop: ""        # TODO: command that drops {name}',
    `  env_from: ${q(cfg.db.env_from)}`,
    '',
    'app:',
    healthcheck ? `  healthcheck: ${q(healthcheck)}` : '  healthcheck: ""  # TODO: URL that answers 2xx when the app runs locally (enables HTTP/browser attacks)',
    '',
  ];
  if (kinds.includes('web') || kinds.includes('mobile')) {
    lines.push('responsive:', `  viewports: [${viewports.join(', ')}]${extraVp.length ? `   # includes widths repeated in repo rules: ${extraVp.join(', ')}` : ''}`, `  min_touch_target_px: ${cfg.responsive.min_touch_target_px}`, '');
  }
  lines.push('categories:', '  disable: []      # e.g. [time-dates] if a category never applies here', '', `handoff: ${cfg.handoff}`, '');
  process.stdout.write(lines.join('\n'));
  process.exit(0);
}

console.log(JSON.stringify({
  root, skill_dir: skillDir,
  paths: { references: path.join(skillDir, 'references'), agents: [path.join(skillDir, 'agents'), path.resolve(skillDir, '..', '..', 'agents')].find((d) => fs.existsSync(d)) || null },
  config: { sources: configSources, repo_file: repoConfigPath, language: cfg.language, models: cfg.models, budgets, handoff, probe_dir_name: cfg.probe_dir_name, deep },
  spec, evidence_dir: (spec && spec.evidence_dir) || cfg.evidence_dir,
  diff: { source: diffSource, base, head, files: changed.length, changed },
  packages, surfaces: Object.fromEntries(Object.entries(surfaces).map(([k, v]) => [k, v.length])), surface_files: surfaces,
  responsive: { viewports, min_touch_target_px: cfg.responsive.min_touch_target_px, tailwindScreens, cssBreakpoints, rules: responsiveRules },
  mobile: { small_ios_pt: cfg.mobile.small_ios_pt, small_android_dp: cfg.mobile.small_android_dp },
  environment: { database, app: { healthcheck, base_url: cfg.app.base_url || null, up: appUp }, probeDirs, hasNybo, config_changed_in_diff: configChangedInDiff },
  code_files_changed: changed.filter((f) => !TESTISH.test(f)).length, categories, batches, warnings,
}, null, 2));
