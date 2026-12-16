#!/usr/bin/env node
// bug-hunt — deterministic target profile. Read-only: prints JSON (or, with --init, a proposed .bug-hunt.yaml).
//
// Usage:
//   node profile.js [--spec <name|path>] [--pr <n>] [--base <ref> [--head <ref> | --worktree]]
//                   [--only backend,web,mobile] [--categories a,b] [--deep] [--repo <dir>]
//                   [--user-config <file>] [--no-network] [--init] [--run-id <id>]
// Exit codes: 0 ok · 2 invalid config (message on stderr: "bug-hunt config: <file>:<line>: <reason>").
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadConfig, readEnv, parseYaml, ConfigError } = require('./lib/config');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const flag = (k) => args.includes(`--${k}`);
const skillDir = path.resolve(__dirname, '..');
const startDir = opt('repo') ? path.resolve(opt('repo')) : process.cwd();
const network = !flag('no-network');
const warnings = [];

// ---------- 0. Commands: never a shell ----------
// Every external command runs with execFileSync and an argument array, so values from config files, spec
// metadata, PR data or CLI flags can never be interpreted as shell syntax.
const MAX_BUFFER = 256 * 1024 * 1024;
const run = (cmd, argv, cwd) => { try { return execFileSync(cmd, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_BUFFER }).trim(); } catch { return ''; } };
const isGit = run('git', ['rev-parse', '--is-inside-work-tree'], startDir) === 'true';
const root = (isGit && run('git', ['rev-parse', '--show-toplevel'], startDir)) || startDir;
if (!isGit) warnings.push('not a git repository: no diff can be computed (run inside a git checkout)');
// core.quotePath=false: non-ASCII paths (e.g. app/configuración/page.tsx) come back as-is instead of C-quoted.
const git = (...a) => (isGit ? run('git', ['-c', 'core.quotePath=false', ...a], root) : '');
const safeRef = (r) => typeof r === 'string' && /^[A-Za-z0-9._/@{}~^-]+$/.test(r) && !r.startsWith('-') && !r.includes('..');
const refExists = (r) => safeRef(r) && !!git('rev-parse', '--verify', '-q', '--end-of-options', `${r}^{commit}`);
const exists = (p) => fs.existsSync(path.join(root, p));
const read = (p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return ''; } };
// NUL-separated listings: paths with quotes, newlines or non-ASCII come back exactly as they are.
const zsplit = (out) => out.split('\0').map((x) => x.replace(/^\n+/, '')).filter(Boolean);
const lsFiles = (...patterns) => zsplit(git('ls-files', '-z', '-co', '--exclude-standard', '--', ...patterns));
const globFiles = (globs) => [...new Set((globs || []).filter((g) => typeof g === 'string' && g && !g.startsWith('-') && !g.startsWith(':')).flatMap((g) => lsFiles(`:(glob)${g}`)))];

// ---------- 1. Config ----------
let cfg; let configSources; let repoConfigPath; let repoConfig;
try { ({ config: cfg, sources: configSources, repoConfigPath, repoConfig } = loadConfig({ skillDir, repoRoot: root, userConfigPath: opt('user-config') })); }
catch (e) { if (e instanceof ConfigError) { process.stderr.write(`bug-hunt config: ${e.message.split('\n').join('\nbug-hunt config: ')}\n`); process.exit(2); } throw e; }
const deep = flag('deep');
const mult = deep ? cfg.budgets.deep_multiplier : 1;
const grace = cfg.budgets.watchdog_grace_minutes ?? 5;
const budgets = {
  hunter_minutes: Math.round(cfg.budgets.hunter_minutes * mult), hunter_tool_calls: Math.round(cfg.budgets.hunter_tool_calls * mult),
  verifier_minutes: Math.round(cfg.budgets.verifier_minutes * mult), verifier_tool_calls: Math.round(cfg.budgets.verifier_tool_calls * mult),
  max_batches: Math.max(1, Math.floor(cfg.budgets.max_batches)),
};
budgets.hunter_watchdog_minutes = budgets.hunter_minutes + grace;
budgets.verifier_watchdog_minutes = budgets.verifier_minutes + grace;
budgets.no_progress_minutes = Math.max(5, Math.ceil(budgets.hunter_minutes * 2 / 3)); // no YAML written yet → stop
// The run cap must fit: hunter watchdog + one relaunch + verifier watchdog + consolidation.
budgets.run_max_minutes = Math.max(Math.round(cfg.budgets.run_max_minutes * mult), 2 * budgets.hunter_watchdog_minutes + budgets.verifier_watchdog_minutes + 5);
const runId = (opt('run-id') && /^[A-Za-z0-9_-]+$/.test(opt('run-id'))) ? opt('run-id') : new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);

// ---------- 2. Spec adapters ----------
const hasNybo = exists('.nybo');
let spec = null;
const specArg = opt('spec');
if (specArg) {
  const safe = !specArg.includes('..') && !path.isAbsolute(specArg);
  const cands = safe ? [['path', specArg], ['nybo', `.nybo/plans/${specArg}`], ['nybo-archived', `.nybo/archived/${specArg}`], ['docs', `docs/${specArg}`]] : [];
  const hit = cands.find(([, c]) => exists(c) && fs.statSync(path.join(root, c)).isDirectory());
  const fileHit = !hit && safe && exists(specArg) && fs.statSync(path.join(root, specArg)).isFile() ? specArg : null;
  if (hit) {
    const [kind, dir] = hit;
    const st = read(`${dir}/status.yaml`);
    const field = (k) => { const m = st.match(new RegExp(`^${k}:\\s*['"]?([^'"\\n]+)`, 'm')); return m ? m[1].trim() : null; };
    const specMd = ['spec.md', 'spec/spec.md', 'spec/requirement.md', 'requirement.md', 'SUMMARY.md', 'README.md'].map((f) => `${dir}/${f}`).find(exists);
    spec = {
      adapter: kind === 'path' ? (dir.includes('.nybo/') ? 'nybo' : 'folder') : kind, name: path.basename(dir), dir, specMd,
      status: field('status'), branch: field('branch'),
      pr_number: field('pr_number') || ((field('pr_url') || '').match(/\/pull\/(\d+)/) || [])[1] || null,
      in_spec_evidence: dir.startsWith('.nybo/') || !!st,
    };
  } else if (fileHit) {
    spec = { adapter: 'file', name: path.basename(fileHit).replace(/\.[^.]+$/, ''), dir: path.dirname(fileHit), specMd: fileHit, in_spec_evidence: false };
  } else warnings.push(`spec "${String(specArg).slice(0, 80)}" not found (looked in: the path, .nybo/plans, .nybo/archived, docs/)`);
}
const prArg = opt('pr');
if (prArg && !/^\d+$/.test(prArg)) warnings.push(`--pr "${String(prArg).slice(0, 40)}" is not a number; ignored`);
const prNum = (prArg && /^\d+$/.test(prArg) ? prArg : null) || (spec && /^\d+$/.test(String(spec.pr_number || '')) ? spec.pr_number : null);
if (!spec && prNum) spec = { adapter: 'github-pr', name: `pr-${prNum}`, dir: null, specMd: null, pr_number: prNum, in_spec_evidence: false };

// ---------- 3. Diff (loud and explicit: never guess silently) ----------
let base = opt('base'); let head = opt('head'); let diffSource = null; const worktree = flag('worktree');
for (const [k, v] of [['base', base], ['head', head]]) if (v !== null && !refExists(v)) { warnings.push(`--${k} "${String(v).slice(0, 80)}" is not an existing ref; diff skipped`); base = null; head = null; diffSource = 'invalid-ref'; }
if (worktree && head) warnings.push('--worktree ignores --head (the working tree is the head)');
if (!diffSource && (!base || (!head && !worktree)) && prNum) {
  if (!network) warnings.push(`PR #${prNum} not resolved: --no-network; pass --base/--head instead`);
  else {
    const j = run('gh', ['pr', 'view', String(prNum), '--json', 'state,mergeCommit,baseRefName,headRefName,headRefOid,body'], root);
    if (!j) warnings.push(`PR #${prNum} not resolved: gh has no access or is not authenticated`);
    else {
      const pr = JSON.parse(j);
      if (spec && spec.adapter === 'github-pr') spec.pr_body = (pr.body || '').slice(0, 20000);
      if (pr.state === 'MERGED' && pr.mergeCommit && /^[0-9a-f]{7,64}$/.test(pr.mergeCommit.oid)) {
        const mc = pr.mergeCommit.oid;
        if (!git('cat-file', '-t', mc)) git('fetch', '-q', 'origin', mc);
        const parents = git('rev-list', '--parents', '-n', '1', mc).split(' ').filter(Boolean);
        if (parents.length > 2) { head = head || parents[2]; base = base || git('merge-base', parents[1], parents[2]); }
        else if (parents.length) { head = head || mc; base = base || `${mc}^`; }
        diffSource = `PR #${prNum} (merged ${mc.slice(0, 9)})`;
      } else {
        // Branch names from a fork are attacker-controlled: only used as validated refs, never in a shell.
        if (safeRef(pr.baseRefName)) git('fetch', '-q', 'origin', '--end-of-options', pr.baseRefName);
        if (/^[0-9a-f]{7,64}$/.test(pr.headRefOid) && !git('cat-file', '-t', pr.headRefOid)) git('fetch', '-q', 'origin', `pull/${prNum}/head`);
        if (/^[0-9a-f]{7,64}$/.test(pr.headRefOid)) head = head || pr.headRefOid;
        base = base || (safeRef(pr.baseRefName) && head ? git('merge-base', `origin/${pr.baseRefName}`, head) : '');
        diffSource = `PR #${prNum} (${String(pr.state).toLowerCase()})`;
      }
      if (!base || !head) warnings.push(`PR #${prNum}: could not compute its diff locally (fetch failed?)`);
    }
  }
  const branchUsable = spec && spec.branch && safeRef(spec.branch) && (refExists(spec.branch) || refExists(`origin/${spec.branch}`));
  if (!diffSource) diffSource = branchUsable ? null : 'unresolved-pr'; // an existing spec branch can still give the diff
}
const symbolicDefault = () => { const s = git('symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'); return refExists(s) ? s : null; };
// Default branch = the candidate whose merge-base with the head is the NEAREST (a stale develop never wins over
// main, and a gitflow feature off develop still compares against develop). Ties prefer origin/HEAD.
let defBranchNote = null;
const defBranch = (tip = 'HEAD') => {
  const cands = [...new Set([symbolicDefault(), 'origin/develop', 'origin/main', 'origin/master', 'develop', 'main', 'master'].filter((r) => r && refExists(r)))];
  if (!cands.length) return null;
  const scored = cands.map((r) => { const mb = git('merge-base', r, tip); return { r, d: mb ? Number(git('rev-list', '--count', `${mb}..${tip}`)) : Infinity }; }).sort((a, b) => a.d - b.d);
  const best = scored[0];
  const others = scored.filter((x) => x.r !== best.r && x.r.replace(/^origin\//, '') !== best.r.replace(/^origin\//, ''));
  if (others.length && others[0].d !== best.d) defBranchNote = `compared against ${best.r} (nearest merge-base; ${others.map((x) => `${x.r}: ${x.d === Infinity ? 'unrelated' : `${x.d} commits`}`).join(', ')})`;
  return best.r;
};
if (!diffSource && (!base || (!head && !worktree)) && spec && spec.branch) {
  if (!safeRef(spec.branch)) { warnings.push(`spec branch in status.yaml is not a valid git ref (${/^-/.test(spec.branch) ? 'starts with "-"' : String(spec.branch).includes('..') ? 'contains ".."' : 'contains characters not allowed in a ref name'}); ignored`); spec.branch = null; }
  else {
    const b = refExists(spec.branch) ? spec.branch : (refExists(`origin/${spec.branch}`) ? `origin/${spec.branch}` : null);
    const d = b ? defBranch(b) : null;
    if (b && d) { head = head || b; base = base || git('merge-base', d, b); diffSource = `branch ${b} vs ${d}`; if (prNum) warnings.push(`using the spec branch ${b} because the PR could not be resolved`); }
    else warnings.push(`spec branch ${spec.branch} ${b ? 'has no default branch to compare with' : 'does not exist locally or on origin'}`);
  }
}
if (!diffSource && spec && spec.branch && (!base || (!head && !worktree)) && prNum) diffSource = 'unresolved-pr';
if (!diffSource && isGit && (!base || (!head && !worktree))) {
  const d = defBranch(worktree ? 'HEAD' : (head || 'HEAD'));
  if (!base && !d) { warnings.push('no default branch found (develop/main/master/origin HEAD): pass --base <ref>'); diffSource = 'no-default-branch'; }
  else {
    if (!worktree) head = head || 'HEAD';
    base = base || git('merge-base', d, worktree ? 'HEAD' : head);
    diffSource = opt('base') ? `args ${base}..${worktree ? 'WORKTREE' : head}` : `${worktree ? 'WORKTREE' : 'HEAD'} vs ${d}`;
  }
}
if (!diffSource) diffSource = opt('base') ? `args ${base}..${worktree ? 'WORKTREE' : head}` : 'none';
if (defBranchNote) warnings.push(defBranchNote);
if (isGit && git('rev-parse', '--is-shallow-repository') === 'true' && (!base || !changed_hint())) warnings.push('shallow clone: the merge-base may be missing; fetch more history (git fetch --unshallow) or pass --base');
function changed_hint() { return base && (head || worktree) ? !!git('diff', '--name-only', '--end-of-options', base, ...(head && !worktree ? [head] : [])) : false; }
const headIsWorktree = worktree && !!base;
const headSha = headIsWorktree ? 'WORKTREE' : (head ? git('rev-parse', '--verify', '-q', '--end-of-options', `${head}^{commit}`) : '');
if (base && !headIsWorktree && headSha && git('rev-parse', `${base}^{commit}`) === headSha) warnings.push('base and head are the same commit (are you on the default branch?): nothing to compare; pass --base, --pr or a spec');
const dirty = isGit && git('status', '--porcelain', '--untracked-files=no');
if (dirty && !headIsWorktree && head === 'HEAD') warnings.push('uncommitted changes are NOT in the diff (use --worktree to include them)');
const headInCheckout = headIsWorktree || !headSha || !!git('merge-base', '--is-ancestor', headSha, 'HEAD') || git('rev-parse', 'HEAD') === headSha
  || run('git', ['merge-base', '--is-ancestor', headSha, 'HEAD'], root) === '';
const diffRange = base ? (headIsWorktree ? [base] : (head ? [base, head] : null)) : null;

// Huge / generated files: measured with --numstat first, excluded from signal text with a warning.
const GENERATED = /(^|\/)(dist|build|out|\.next|coverage|vendor|node_modules|generated|__generated__|\.dart_tool|Pods)\/|\.min\.(js|css)$|\.map$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Podfile\.lock|pubspec\.lock|go\.sum|Cargo\.lock|composer\.lock)$|\.snap$/;
const MAX_FILE_LINES = 5000;
let changed = []; let diffText = ''; const skippedForSignals = [];
if (diffRange) {
  changed = zsplit(git('diff', '-z', '--no-renames', '--name-only', '--end-of-options', ...diffRange));
  if (headIsWorktree) changed.push(...zsplit(git('ls-files', '-z', '-o', '--exclude-standard')));
  changed = [...new Set(changed)];
  const numstat = zsplit(git('diff', '-z', '--no-renames', '--numstat', '--end-of-options', ...diffRange));
  const big = new Set();
  for (const l of numstat) { const [a, d, f] = l.split('\t'); const n = (a === '-' ? 0 : +a) + (d === '-' ? 0 : +d); if (f && (n > MAX_FILE_LINES || a === '-')) big.add(f); }
  const forSignals = changed.filter((f) => !GENERATED.test(f) && !big.has(f));
  skippedForSignals.push(...changed.filter((f) => GENERATED.test(f)));
  for (let k = 0; k < forSignals.length; k += 400) diffText += `${git('diff', '--no-renames', '--end-of-options', ...diffRange, '--', ...forSignals.slice(k, k + 400).map((f) => `:(literal)${f}`))}\n`;
  // Huge hand-written files still contribute signals: their first 2000 diff lines.
  for (const f of [...big].filter((x) => !GENERATED.test(x)).slice(0, 20)) {
    const d = git('diff', '--no-renames', '--end-of-options', ...diffRange, '--', `:(literal)${f}`);
    if (d && !/^Binary files/m.test(d)) diffText += `${d.split('\n').slice(0, 2000).join('\n')}\n`; else skippedForSignals.push(f);
  }
  if ([...big].some((x) => !GENERATED.test(x))) warnings.push(`${[...big].filter((x) => !GENERATED.test(x)).length} very large hand-written file(s): only their first 2000 diff lines feed signal detection`);
  if (skippedForSignals.length) warnings.push(`${skippedForSignals.length} generated/binary files excluded from signal detection (still listed in diff.changed)`);
  if (forSignals.length && !diffText.trim()) warnings.push('diff text could not be read (too large?): categories come from file paths only');
}
if (diffRange && !changed.length) warnings.push('empty diff: nothing changed between base and head');

// ---------- 4. Packages and surfaces ----------
const MANIFEST_RE = /(^|\/)(package\.json|pubspec\.yaml|pyproject\.toml|requirements[^/]*\.txt|go\.mod|Gemfile|pom\.xml|build\.gradle(\.kts)?|[^/]+\.csproj|capacitor\.config\.[a-z]+|app\.json|project\.json)$/;
const IGNORED_DIR = /(^|\/)(node_modules|vendor|Pods|\.dart_tool|dist|build|\.next|fixtures?|__fixtures__|examples?|test|tests|e2e)\//;
let manifests = lsFiles('*package.json', '*pubspec.yaml', '*pyproject.toml', '*requirements*.txt', '*go.mod', '*Gemfile', '*pom.xml', '*build.gradle*', '*.csproj', '*capacitor.config.*', '*app.json', '*project.json')
  .filter((f) => MANIFEST_RE.test(f) && !IGNORED_DIR.test(f));
if (manifests.length > 500) { warnings.push(`${manifests.length} manifests found; only the 500 shallowest are read`); manifests = manifests.sort((a, b) => a.split('/').length - b.split('/').length).slice(0, 500); }
const has = (deps, re) => Object.keys(deps).some((d) => re.test(d));
const packages = [];
for (const f of manifests) {
  const dir = path.dirname(f) === '.' ? '' : path.dirname(f);
  const t = read(f); const kinds = new Set(); const tools = new Set(); const fw = new Set();
  if (f.endsWith('package.json')) {
    let p = {}; try { p = JSON.parse(t); } catch { warnings.push(`${f}: invalid JSON, skipped`); continue; }
    const deps = { ...p.dependencies, ...p.devDependencies, ...p.peerDependencies };
    if (has(deps, /^@nestjs\/core$|^express$|^fastify$|^koa$|^@hapi\/hapi$|^hono$|^@trpc\/server$|^@apollo\/server$/)) kinds.add('backend');
    if (has(deps, /^typeorm$|^prisma$|^@prisma\/client$|^sequelize$|^mongoose$|^knex$|^drizzle-orm$|^mysql2$|^pg$|^better-sqlite3$/)) fw.add('db');
    if (has(deps, /^next$|^react-dom$|^vue$|^nuxt$|^svelte$|^@sveltejs\/kit$|^@angular\/core$|^solid-js$|^astro$|^vite$/)) kinds.add('web');
    if (has(deps, /^react-native$|^expo$/)) { kinds.add('mobile'); fw.add('react-native'); }
    else if (has(deps, /^react$|^vue$/)) { kinds.add('web'); if (!has(deps, /^react-dom$|^next$|^vite$|^nuxt$/)) fw.add('component-library'); }
    if (has(deps, /^@capacitor\/core$|^@ionic\//)) { kinds.add('mobile'); fw.add('hybrid'); }
    if (has(deps, /^next-pwa$|^@ducanh2912\/next-pwa$|^workbox-|^vite-plugin-pwa$/)) fw.add('pwa');
    if (has(deps, /^tailwindcss$/)) fw.add('tailwind');
    if (deps.next && (exists(dir ? `${dir}/app/api` : 'app/api') || exists(dir ? `${dir}/pages/api` : 'pages/api') || exists(dir ? `${dir}/src/app/api` : 'src/app/api'))) fw.add('api-routes');
    if (has(deps, /^@sveltejs\/kit$|^nuxt$|^@remix-run\/|^@solidjs\/start$|^astro$/)) fw.add('fullstack');
    ['next', 'react-dom', 'vue', '@angular/core', '@nestjs/core', 'express', 'expo', 'react-native', 'typeorm', 'prisma', '@prisma/client', '@capacitor/core'].forEach((d) => deps[d] && fw.add(d));
    if (deps.jest || p.jest || deps['jest-expo']) tools.add('jest');
    if (deps.vitest) tools.add('vitest');
    if (deps['@playwright/test'] || deps.playwright) tools.add('playwright');
    if (deps.cypress) tools.add('cypress');
    if (has(deps, /^@testing-library\//)) tools.add('testing-library');
    if (deps.detox) tools.add('detox');
    if (deps.supertest) tools.add('supertest');
  } else if (f.endsWith('project.json')) {
    // Nx project: the executors tell exactly what the project is.
    let p = {}; try { p = JSON.parse(t); } catch { continue; }
    const ex = JSON.stringify(p.targets || {});
    if (/@nx\/nest|@nrwl\/nest|@nestjs|@nx\/node|@nx\/express|@nrwl\/node/.test(ex)) kinds.add('backend');
    if (/@nx\/next|@nrwl\/next|@nx\/react|@nrwl\/react|@nx\/angular|@angular-devkit\/build-angular|@nx\/vite|@nx\/web|@nx\/vue/.test(ex)) kinds.add('web');
    if (/@nx\/expo|@nrwl\/expo|@nx\/react-native|@nrwl\/react-native/.test(ex)) kinds.add('mobile');
    if (!kinds.size) continue;
    fw.add('nx-project');
  } else if (f.endsWith('pubspec.yaml')) {
    if (/\bflutter\s*:/.test(t)) { kinds.add('mobile'); fw.add('flutter'); tools.add('flutter_test'); }
  } else if (/pyproject|requirements/.test(f)) {
    if (/django|fastapi|flask|starlette/i.test(t)) kinds.add('backend');
    if (/pytest/i.test(t)) tools.add('pytest');
    if (/sqlalchemy|django|psycopg|pymysql/i.test(t)) fw.add('db');
  } else if (f.endsWith('go.mod')) { kinds.add('backend'); tools.add('go test'); if (/gorm|sqlx|pgx|database\/sql/.test(t)) fw.add('db'); }
  else if (f.endsWith('Gemfile')) { if (/rails|sinatra/.test(t)) kinds.add('backend'); tools.add(/rspec/.test(t) ? 'rspec' : 'minitest'); }
  else if (/pom.xml|build.gradle/.test(f)) {
    if (/spring-boot|ktor|micronaut|quarkus/.test(t)) kinds.add('backend');
    if (/com\.android\.(application|library)/.test(t)) { kinds.add('mobile'); fw.add('android'); }
    tools.add('junit');
  } else if (f.endsWith('.csproj') && /Microsoft\.AspNetCore|Sdk\.Web/.test(t)) { kinds.add('backend'); tools.add('dotnet test'); }
  else if (/capacitor\.config/.test(f)) { kinds.add('mobile'); fw.add('hybrid'); }
  else if (f.endsWith('app.json') && /"expo"\s*:/.test(t)) { kinds.add('mobile'); fw.add('expo'); }
  if (kinds.size || tools.size || fw.size) packages.push({ dir, manifest: f, kinds: [...kinds], frameworks: [...fw], tools: [...tools] });
}
if (lsFiles('*.xcodeproj/project.pbxproj').length) packages.push({ dir: 'ios', manifest: 'xcodeproj', kinds: ['mobile'], frameworks: ['ios'], tools: ['xctest'] });
const workspaces = [exists('pnpm-workspace.yaml') && 'pnpm', exists('turbo.json') && 'turbo', exists('nx.json') && 'nx', exists('lerna.json') && 'lerna',
  (() => { try { return JSON.parse(read('package.json')).workspaces ? 'npm/yarn' : false; } catch { return false; } })()].filter(Boolean);

const kindsByDir = new Map();
for (const p of packages) kindsByDir.set(p.dir, new Set([...(kindsByDir.get(p.dir) || []), ...p.kinds]));
const ownerDir = (f) => [...kindsByDir.keys()].filter((d) => !d || f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0];
const kindsOf = (f) => { const d = ownerDir(f); return d === undefined ? [] : [...kindsByDir.get(d)]; };
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro|py|go|rb|java|kt|kts|cs|dart|swift|php|rs|sql|prisma|graphql)$/;
const STYLE = /\.(css|scss|sass|less)$/;
const UI = /\.(tsx|jsx|vue|svelte|astro|html|css|scss|sass|less|dart|swift)$/;
const TESTISH = /(\.spec\.|\.test\.|\.e2e\.|_test\.|__tests__\/|(^|\/)(test|tests|e2e|cypress|playwright|__mocks__|fixtures?)\/|\.stories\.|\.snap$|CHANGELOG)/i;
const BACKEND_PATH = /(^|\/)(app|src\/app)\/api\/|(^|\/)(src\/)?pages\/api\/|(^|\/)(server|backend)\/|\.(controller|entity|resolver|repository|dto|guard|interceptor|middleware|migration|gateway)\.[a-z]+$|(^|\/)migrations?\/|(^|\/)prisma\/schema\.prisma$|\.sql$/i;
const WEB_UI_NAME = /\.(component|page|layout|view|screen)\.[a-z]+$/i;
const surfaces = { backend: [], web: [], mobile: [], shared: [], tests: [], other: [] };
// Server-side code inside fullstack web frameworks (Next server actions / route handlers, SvelteKit +server, Remix
// loaders/actions, "server-only" modules, ORM/DB access) is backend even though it lives in a web package.
const SERVER_FILE = /(^|\/)\+(page|layout)?\.?server\.[a-z]+$|\.server\.[a-z]+$|(^|\/)(app|src\/app|src\/routes|app\/routes)\/(.+\/)?(actions|loaders?)\.(ts|js)$|(^|\/)server\//;
const SERVER_CONTENT = /^\s*['"]use server['"]|from\s+['"](server-only|@prisma\/client|drizzle-orm[^'"]*|mongoose|knex|typeorm|sequelize|pg|mysql2[^'"]*|better-sqlite3|@vercel\/postgres|@neondatabase\/[^'"]+)['"]|\bprisma\.\$?\w+|\bdb\.(select|insert|update|delete|query|transaction)\(/m;
const CLIENT_CONTENT = /^\s*['"]use client['"]/m;
const headContent = (f) => { if (headIsWorktree) return read(f); return headSha ? git('show', `${headSha}:${f}`).slice(0, 200000) : ''; };
let contentChecks = 0; let contentSkipped = 0;
for (const f of changed) {
  const kinds = kindsOf(f);
  if (TESTISH.test(f)) { surfaces.tests.push(f); continue; }
  if (GENERATED.test(f)) { surfaces.other.push(f); continue; }
  if (!CODE.test(f) && !STYLE.test(f) && !/\.html$/.test(f)) { surfaces.other.push(f); continue; }
  if (/^(ios|android)\//.test(f) || /\.(dart|swift)$/.test(f) || (/\.kt$/.test(f) && kinds.includes('mobile'))
    || (kinds.includes('mobile') && !kinds.includes('web') && /\.(tsx|jsx|ts|js)$/.test(f))) surfaces.mobile.push(f);
  else if (BACKEND_PATH.test(f) && CODE.test(f) && !WEB_UI_NAME.test(f)) surfaces.backend.push(f);
  else if (kinds.includes('web') && /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) && !UI.test(f.replace(/\.tsx$|\.jsx$/, '.ts')) && !WEB_UI_NAME.test(f) && (() => {
    // Content decides when it is cheap: "use client" is always web; "use server" / server-only / ORM access is backend.
    if (contentChecks >= 300) { contentSkipped++; return SERVER_FILE.test(f); }
    contentChecks++;
    const c = headContent(f);
    if (CLIENT_CONTENT.test(c)) return false;
    return SERVER_FILE.test(f) || SERVER_CONTENT.test(c);
  })()) surfaces.backend.push(f);
  // In a package that ships a web app, anything else is web (API clients, hooks, components, client libs).
  else if (kinds.includes('web')) surfaces.web.push(f);
  else if (kinds.includes('backend')) surfaces.backend.push(f);
  else surfaces.shared.push(f);
}
if (contentSkipped) warnings.push(`${contentSkipped} files classified by path only (content check limited to 300 files)`);
const hybrid = packages.some((p) => p.frameworks.includes('hybrid'));
if (hybrid && surfaces.web.length && !surfaces.mobile.length) surfaces.mobile.push(...surfaces.web.filter((f) => UI.test(f)));
const webUiChanged = surfaces.web.filter((f) => UI.test(f) || WEB_UI_NAME.test(f));
const repoHasBackend = packages.some((p) => p.kinds.includes('backend') || p.frameworks.includes('api-routes') || p.frameworks.includes('fullstack'));

// ---------- 5. Repo rules ----------
const ruleSources = cfg.rules_sources || [];
const ruleFileRank = new Map();
ruleSources.forEach((g, idx) => { for (const f of globFiles([g])) if (!ruleFileRank.has(f)) ruleFileRank.set(f, idx); });
const ruleFiles = [...ruleFileRank.keys()].sort((a, b) => ruleFileRank.get(a) - ruleFileRank.get(b));
const VIEWPORT = /\b(2[89]\d|3[0-9]\d|4[0-3]\d|7[0-9]\d|8[0-3]\d|10[0-9]\d|12[0-9]\d|1[34][0-9]\d|19[0-9]\d)\s?px\b/g;
const VIEWPORT_ONE = /^(2[89]\d|3[0-9]\d|4[0-3]\d|7[0-9]\d|8[0-3]\d|10[0-9]\d|12[0-9]\d|1[34][0-9]\d|19[0-9]\d)px$/;
const RESP_WORDS = /\b(responsive|viewport|mobile[- ]first|breakpoints?|media quer\w*|desbord\w*|overflow-x|horizontal scroll|scroll horizontal|safe[- ]area|notch|touch target|tap target|objetivo t[aá]ctil|landscape|orientaci[oó]n horizontal|font scal\w*|dynamic type|text-overflow|ellipsis|texto truncado)\b/i;
const LAYOUT_CTX = /\b(anchos?|widths?|pantallas?|screens?|vistas?|m[oó]vil|mobile|tablet|navegador|browser|viewports?|desktop|escritorio|playwright)\b/i;
const weakSource = (f) => (ruleFileRank.get(f) ?? 99) >= ruleSources.findIndex((g) => /^(docs|z-docs)\//.test(g)) && /^(docs|z-docs)\//.test(f);
const responsiveRules = []; const viewportsSeen = new Map();
for (const f of ruleFiles) {
  const t = read(f); if (!t || t.length > 2000000) continue;
  t.split('\n').forEach((l, i) => {
    // "320, 375, 390 and 430 px" → every number of the list, not only the last one before "px".
    const listed = (l.match(/\b\d{3,4}(?:\s*(?:,|\/|and|y|e|or|o)\s*\d{3,4})+\s?px\b/gi) || []).flatMap((m) => m.match(/\d{3,4}/g)).map((n) => `${n}px`);
    const vps = [...new Set([...(l.match(VIEWPORT) || []).map((v) => v.replace(/\s/g, '')), ...listed])].filter((v) => VIEWPORT_ONE.test(v));
    const strong = RESP_WORDS.test(l);
    // In weak sources (general docs) only lines that talk about responsiveness count; in rule files a px width in a
    // layout context counts too. "320 px WebP thumbnail" never counts.
    const counts = strong || (vps.length && LAYOUT_CTX.test(l) && (!weakSource(f) || vps.length >= 2));
    if (!counts) return;
    vps.forEach((v) => { const n = parseInt(v, 10); viewportsSeen.set(n, (viewportsSeen.get(n) || 0) + 1); });
    responsiveRules.push({ file: f, line: i + 1, text: l.trim().slice(0, 220), rank: ruleFileRank.get(f) });
  });
}
responsiveRules.sort((a, b) => a.rank - b.rank);
let tailwindScreens = null;
const twCfg = lsFiles('tailwind.config.*', '*/tailwind.config.*')[0];
if (twCfg) { const m = read(twCfg).match(/screens\s*:\s*\{([\s\S]*?)\}/); tailwindScreens = m ? m[1].replace(/\s+/g, ' ').trim() : 'v3 defaults (sm 640, md 768, lg 1024, xl 1280, 2xl 1536)'; }
else if (packages.some((p) => p.frameworks.includes('tailwind'))) {
  const v4 = git('grep', '-h', '-E', '-e', '--breakpoint-[a-z0-9]+:', '--', '*.css').split('\n').slice(0, 10).join(' ').replace(/\s+/g, ' ').trim();
  tailwindScreens = v4 ? `v4 @theme: ${v4}` : 'v4 defaults (sm 640, md 768, lg 1024, xl 1280, 2xl 1536)';
}
const cssBreakpoints = [...new Set((git('grep', '-h', '-o', '-E', '-e', '@media[^{]*\\(m(in|ax)-width:\\s*[0-9]+px', '--', '*.css', '*.scss', '*.tsx', '*.vue').split('\n').slice(0, 400).join('\n').match(/[0-9]+px/g) || []))].slice(0, 20);
const viewports = [...new Set([...(cfg.responsive.viewports || []), ...[...viewportsSeen.entries()].filter(([, c]) => c >= cfg.responsive.rule_viewport_min_mentions).map(([v]) => v)])].sort((a, b) => a - b);

// ---------- 6. Design rules ----------
let allDeps = {};
for (const p of packages.filter((x) => x.manifest.endsWith('package.json'))) { try { const j = JSON.parse(read(p.manifest)); allDeps = { ...allDeps, ...j.dependencies, ...j.devDependencies, ...j.peerDependencies }; } catch { /* skip */ } }
const LIBS = [[/^@radix-ui\//, 'Radix UI'], [/^@mui\/material$/, 'MUI'], [/^antd$/, 'Ant Design'], [/^@chakra-ui\/react$/, 'Chakra UI'], [/^vuetify$/, 'Vuetify'],
  [/^@angular\/material$/, 'Angular Material'], [/^@mantine\/core$/, 'Mantine'], [/^tamagui$/, 'Tamagui'], [/^react-native-paper$/, 'React Native Paper'], [/^@headlessui\/react$/, 'Headless UI'], [/^primereact$|^primevue$/, 'PrimeReact/PrimeVue']];
const detectedLibs = LIBS.filter(([re]) => Object.keys(allDeps).some((d) => re.test(d))).map(([, n]) => n);
const shadcn = lsFiles('components.json', '*/components.json').find((f) => /"aliases"|"style"/.test(read(f)));
if (shadcn) detectedLibs.unshift(`shadcn/ui (${shadcn})`);
const designSources = globFiles(cfg.design.sources).filter((f) => !/node_modules/.test(f)).slice(0, 30);
const designTokens = globFiles(cfg.design.tokens).filter((f) => !/node_modules|\.(spec|test)\./.test(f)).slice(0, 30);
const contractDir = spec && spec.dir && ['design/DESIGN.md', 'design/design.spec.json'].some((f) => exists(`${spec.dir}/${f}`)) ? `${spec.dir}/design` : null;
const design = {
  sources: designSources, tokens: designTokens,
  contract: contractDir ? { dir: contractDir, files: ['DESIGN.md', 'design.spec.json', 'reference.png'].filter((f) => exists(`${contractDir}/${f}`)) } : null,
  contrast_min: cfg.design.contrast_min, contrast_large_min: cfg.design.contrast_large_min,
  component_library: cfg.design.component_library || detectedLibs.join(', ') || null,
  spacing_scale: cfg.design.spacing_scale || [], typography_scale: cfg.design.typography_scale || [], rules: cfg.design.rules || [],
};
const hasDesignInfo = !!(design.sources.length || design.tokens.length || design.contract || design.component_library || design.rules.length);

// ---------- 7. Categories ----------
let curFile = ''; const codeLines = [];
for (const l of diffText.split('\n')) {
  if (l.startsWith('diff --git ')) { curFile = l.split(' b/')[1] || ''; continue; }
  if (TESTISH.test(curFile) || !(CODE.test(curFile) || STYLE.test(curFile))) continue;
  if ((l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---')) codeLines.push(l.slice(1));
}
const codeChanged = changed.filter((f) => !TESTISH.test(f) && !GENERATED.test(f) && (CODE.test(f) || STYLE.test(f)));
const corpusOf = (files) => { const set = new Set(files); let cur = ''; const out = [];
  for (const l of diffText.split('\n')) { if (l.startsWith('diff --git ')) { cur = l.split(' b/')[1] || ''; continue; } if (set.has(cur) && (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---')) out.push(l.slice(1)); }
  return `${files.join('\n')}\n${out.join('\n')}`.toLowerCase(); };
const specText = ((spec && spec.specMd ? read(spec.specMd) : '') + (spec && spec.pr_body ? spec.pr_body : '')).toLowerCase().slice(0, 100000);
const MIN = 3;
const countIn = (text, re) => (text.match(re) || []).length;
const cats = [];
const add = (id, surface, reason) => { if (!cats.some((c) => c.id === id)) cats.push({ id, surface, reason }); };
const onlySurf = (opt('only') || '').split(',').filter(Boolean);
const want = (s) => !onlySurf.length || onlySurf.includes(s);
const SIG = {
  concurrency: /\btransactions?\b|queryrunner|\bfor update\b|\block(s|ed|ing)?\b|\bmutex\b|\bsemaphore\b|\boptimistic\b|\bconcurren\w*|\brace condition|\bcron\b|\bqueues?\b|bullmq|\bretr(y|ies)\b|\bsagas?\b|goroutine|asyncio|\bthreads?\b|\badvisory\b/g,
  money: /\bamounts?\b|\bprices?\b|\bcosts?\b|\bcents\b|\btotals?\b|\bsubtotals?\b|\btax(es)?\b|\bdiscounts?\b|\binvoices?\b|\bpayments?\b|\bbalances?\b|\bcurrenc(y|ies)\b|\baverage\w*|\bround\(|tofixed|\bdecimal\b/g,
  stock: /\bstock\b|\binventor(y|ies)\b|\bkardex\b|\bonhand\b|\bon_hand\b|\bquantit(y|ies)\b|\bwarehouses?\b|\bbodegas?\b|\breserv(e|ed|ation)\b|\blots?\b/g,
  tenancy: /\btenants?\b|\btenant_?id\b|\bpartner_?id\b|\borganization_?id\b|\borg_?id\b|\baccount_?id\b|\bworkspace_?id\b|multi-tenant/g,
  auth: /\bguards?\b|\bpermissions?\b|\broles?\b|@roles|@permissions|\bauth(z|orization|orize[ds]?|enticat\w*)?\b|\bjwt\b|\bsessions?\b|\bacl\b|\bpolic(y|ies)\b|login_required|\bcan[A-Z_]\w*/g,
  http: /\bcontrollers?\b|@(get|post|patch|put|delete)\(|\brouter\.|\broutes?\b|\bdto\b|\bendpoints?\b|\bstatus code|httpexception|\bserializers?\b|\bviewsets?\b|handlefunc|nextresponse|nextrequest|\bres\.status\(/g,
  data: /\bmigrations?\b|@entity|@column|\bschema\b|\balter table\b|\bcreate table\b|\bcreate (unique )?index\b|\bforeign key\b|\.sql\b|\bmodels\.\w+|prisma\.\w+|@@index|@relation/g,
  time: /\bdates?\b|\btimezones?\b|\btz\b|\butc\b|dayjs|moment\(|luxon|\bcron\b|\bschedul\w*|\bexpir\w*|\bttl\b|\bperiods?\b|\bdatetime\b|toisostring|getday\(|setdate\(|\bmidnight\b/g,
  idempotency: /idempoten\w*|\bwebhooks?\b|\bretr(y|ies)\b|\bdedup\w*|\bupsert\w*|\breplay\w*|\boutbox\b|\bon conflict\b|\bon duplicate key\b/g,
  forms: /\bforms?\b|\binputs?\b|\bvalidat\w*|\bzod\b|\byup\b|onsubmit|register\(|useform|formik|\bschema\b/g,
  i18n: /locales?\/|\bi18n\b|\bt\(['"`]|\bintl\b|\btranslations?\b|usetranslation/g,
  webAuth: /\bpermissions?\b|\broles?\b|\bcan[a-z]\w*\(|hasrole|\bgates?\b|\bguards?\b|\bredirect\w*|\bmiddleware\b|usesession|getsession/g,
  pwa: /service.?worker|\bmanifest\b|serviceworker|\bpush\b|\boffline\b/g,
  mobilePerm: /\bpermissions?\b|\bcamera\b|\blocation\b|\bnotifications?\b|\bcontacts\b|\bphotos\b|\bbluetooth\b|\bmicrophone\b/g,
  mobileNav: /deep.?link|\blinking\b|universal link|\bnavigation\b|navigate\(|\brouter\b|gorouter|\bnavigator\b/g,
};
const backendFiles = [...surfaces.backend, ...(repoHasBackend && !surfaces.web.length ? surfaces.shared : [])];
if (want('backend') && backendFiles.length) {
  const text = corpusOf(backendFiles);
  const s = Object.fromEntries(['concurrency', 'money', 'stock', 'tenancy', 'auth', 'http', 'data', 'time', 'idempotency'].map((k) => { const n = countIn(text, SIG[k]); return [k, n >= MIN ? n : 0]; }));
  if (s.concurrency) add('concurrency', 'backend', `${s.concurrency} signals (transactions, locks, jobs, queues)`);
  if (s.money + s.stock) add('money-stock-invariants', 'backend', `${s.money} money / ${s.stock} stock signals`);
  else if (countIn(specText, /invariant|average|promedio|kardex|stock|money|dinero|balance|saldo/g) >= 5) add('money-stock-invariants', 'backend', 'the spec declares money/stock invariants');
  if (s.tenancy) add('tenancy-isolation', 'backend', `${s.tenancy} tenancy signals`);
  if (s.auth) add('authz', 'backend', `${s.auth} auth/permission signals`);
  if (s.http) add('http-contract', 'backend', `${s.http} route/DTO signals`);
  if (s.data) add('data-migrations', 'backend', `${s.data} schema/migration signals`);
  if (s.time) add('time-dates', 'backend', `${s.time} date/timezone signals`);
  if (s.idempotency) add('idempotency', 'backend', `${s.idempotency} retry/event signals`);
  add('edge-inputs-errors', 'backend', 'always: input edges, nulls, empties, errors, invalid states');
}
if (want('web') && surfaces.web.length) {
  const text = corpusOf(surfaces.web);
  add('web-state-data', 'web', `${surfaces.web.length} web files: state, cache, fetching, UI races`);
  if (countIn(text, SIG.forms) >= MIN) add('web-forms', 'web', 'forms / validation in the diff');
  if (countIn(text, SIG.i18n) >= MIN) add('web-i18n', 'web', 'copy / i18n in the diff');
  if (countIn(text, SIG.webAuth) >= MIN) add('web-authz-routing', 'web', 'UI permissions / routing in the diff');
  if (packages.some((p) => p.frameworks.includes('pwa')) || countIn(text, SIG.pwa) >= MIN) add('web-pwa-offline', 'web', 'PWA / service worker / push');
  if (webUiChanged.length) {
    add('web-responsive', 'web-ui', `${webUiChanged.length} UI files; viewports ${viewports.join('/')}; ${responsiveRules.length} repo responsive rules`);
    add('web-a11y-states', 'web-ui', 'UI changed: empty/loading/error states, keyboard, focus, contrast');
    if (hasDesignInfo) add('design-conformance', 'web-ui', `design info: ${[design.contract && 'contract', design.sources.length && `${design.sources.length} docs`, design.tokens.length && `${design.tokens.length} token files`, design.component_library, design.rules.length && `${design.rules.length} rules`].filter(Boolean).join(', ')}`);
  }
}
if (want('mobile') && surfaces.mobile.length) {
  const text = corpusOf(surfaces.mobile);
  add('mobile-platform-layout', 'mobile', `${surfaces.mobile.length} mobile files: screen sizes, safe areas, keyboard, font scale, iOS vs Android`);
  add('mobile-lifecycle-offline', 'mobile', 'background/foreground, flaky network, retries, persisted state');
  if (countIn(text, SIG.mobilePerm) >= MIN) add('mobile-permissions', 'mobile', 'OS permissions in the diff');
  if (countIn(text, SIG.mobileNav) >= MIN) add('mobile-navigation-deeplinks', 'mobile', 'navigation / deep links in the diff');
  if (hasDesignInfo && !cats.some((c) => c.id === 'design-conformance')) add('design-conformance', 'mobile', 'design info present and mobile UI changed');
}
const onlyCats = [...new Set([...(opt('categories') || '').split(',').filter(Boolean), ...(cfg.categories.only || [])])];
const knownCats = new Set(cats.map((c) => c.id));
for (const c of [...onlyCats, ...(cfg.categories.disable || [])]) if (!/^[a-z-]+$/.test(c)) warnings.push(`unknown category "${String(c).slice(0, 40)}" ignored`);
const categories = cats.filter((c) => !(cfg.categories.disable || []).includes(c.id) && (!onlyCats.length || onlyCats.includes(c.id)));
if (onlyCats.length) for (const c of onlyCats) if (!knownCats.has(c)) warnings.push(`category "${c}" requested but not applicable to this diff`);

const CATALOG = (id) => (id === 'design-conformance' ? ['categories-design.md'] : id.startsWith('mobile-') ? ['categories-mobile.md'] : id === 'web-responsive' ? ['categories-responsive.md']
  : id.startsWith('web-') ? ['categories-web.md'] : ['categories-backend.md']);
const batchesDef = [
  ['backend-data', ['concurrency', 'money-stock-invariants', 'tenancy-isolation', 'data-migrations', 'idempotency']],
  ['backend-api', ['authz', 'http-contract', 'time-dates', 'edge-inputs-errors']],
  ['web', ['web-state-data', 'web-forms', 'web-i18n', 'web-authz-routing', 'web-pwa-offline']],
  ['web-ui', ['web-responsive', 'web-a11y-states', 'design-conformance']],
  ['mobile', ['mobile-platform-layout', 'mobile-lifecycle-offline', 'mobile-permissions', 'mobile-navigation-deeplinks']],
];
const batches = batchesDef.map(([id, ids]) => ({ id, categories: categories.filter((c) => ids.includes(c.id) && (id !== 'web-ui' || c.surface === 'web-ui') && (id !== 'mobile' || c.surface === 'mobile' || c.id !== 'design-conformance')).map((c) => c.id) }))
  .map((b) => (b.id === 'mobile' && categories.some((c) => c.id === 'design-conformance' && c.surface === 'mobile') ? { ...b, categories: [...b.categories, 'design-conformance'] } : b))
  .filter((b) => b.categories.length);
while (batches.length > budgets.max_batches) { const a = batches.pop(); const t = batches[batches.length - 1]; t.categories.push(...a.categories); t.id = `${t.id}__${a.id}`; }
for (const b of batches) b.catalogs = [...new Set(b.categories.flatMap(CATALOG))];

// ---------- 8. Environment: database, app, services, auth, browser ----------
const envFile = cfg.db.env_from || '.env';
const env = { ...readEnv(path.join(root, envFile)) };
const envAny = { ...readEnv(path.join(root, '.env.test')), ...readEnv(path.join(root, '.env.e2e')), ...readEnv(path.join(root, '.env.local')), ...env };
const url = env.DATABASE_URL || env.DB_URL || '';
const u = url.match(/^(\w+):\/\/([^:@/]+)(?::([^@/]*))?@([^:/]+)(?::(\d+))?\/([^?]+)/);
const conn = {
  host: env.DB_HOST || env.TYPEORM_HOST || env.MYSQL_HOST || env.PGHOST || (u && u[4]) || null,
  port: env.DB_PORT || env.TYPEORM_PORT || env.MYSQL_PORT || env.PGPORT || (u && u[5]) || null,
  user: env.DB_USER || env.DB_USERNAME || env.TYPEORM_USERNAME || env.MYSQL_USER || env.PGUSER || (u && u[2]) || null,
  password_set: !!(env.DB_PASSWORD || env.DB_PASS || env.TYPEORM_PASSWORD || env.MYSQL_PASSWORD || env.PGPASSWORD || (u && u[3])),
  source: env.DB_NAME || env.DB_DATABASE || env.TYPEORM_DATABASE || env.MYSQL_DATABASE || env.PGDATABASE || (u && u[6]) || null,
};
// Values substituted into the repo's bootstrap/drop/seed commands must be inert.
if (conn.port && !/^\d{1,5}$/.test(String(conn.port))) { warnings.push('DB port from the env file is not numeric; ignored'); conn.port = null; }
if (conn.source && !/^[A-Za-z0-9_$-]+$/.test(conn.source)) { warnings.push('source DB name from the env file has unsafe characters; ignored'); conn.source = null; }
if (conn.host && !/^[A-Za-z0-9_.:-]+$/.test(conn.host)) { warnings.push('DB host from the env file has unsafe characters; ignored'); conn.host = null; }
if (conn.user && !/^[A-Za-z0-9_.@-]+$/.test(conn.user)) { warnings.push('DB user from the env file has unsafe characters; ignored'); conn.user = null; }
// Committed probes that can clone/drop a disposable DB (--bootstrap and --drop). Most recently changed first.
let pkgScripts = {}; try { pkgScripts = JSON.parse(read('package.json')).scripts || {}; } catch { /* none */ }
const pm = exists('pnpm-lock.yaml') ? 'pnpm' : exists('yarn.lock') ? 'yarn' : 'npm';
const probeCandidates = [];
for (const [name, cmd] of Object.entries(pkgScripts)) {
  if (!/^[\w:.-]+$/.test(name)) continue;
  const file = (String(cmd).match(/([\w./-]*probes?\/[\w.-]+\.(ts|js|cjs|mjs))/) || [])[1];
  if (!file) continue;
  const src = read(file);
  if (!/--bootstrap/.test(src) || !/--drop/.test(src)) continue;
  const nameVar = (src.match(/process\.env\.(\w*DB_NAME\w*)/) || [])[1] || 'PROBE_DB_NAME';
  const portVar = (src.match(/process\.env\.(\w*DB_PORT\w*)/) || [])[1];
  const srcVar = (src.match(/process\.env\.(\w*SOURCE_DB\w*)/) || [])[1];
  const vars = `${nameVar}={name}${portVar ? ` ${portVar}={port}` : ''}`;
  const runCmd = `${pm} run ${name} --`;
  probeCandidates.push({ script: name, file, changed_at: Number(git('log', '-1', '--format=%ct', '--', file)) || 0,
    bootstrap: `${vars}${srcVar ? ` ${srcVar}={source}` : ''} ${runCmd} --bootstrap`, drop: `${vars} ${runCmd} --drop` });
}
probeCandidates.sort((a, b) => b.changed_at - a.changed_at);
const detected = probeCandidates[0] || null;
const nameRe = new RegExp(cfg.db.name_pattern || '^[a-z0-9_]+$');
const suggestedDbName = `${cfg.db.disposable_prefix || 'drill_'}bh_${runId}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
if (!nameRe.test(suggestedDbName)) warnings.push(`suggested db name "${suggestedDbName}" does not match db.name_pattern`);
const needsDb = categories.some((c) => ['concurrency', 'money-stock-invariants', 'tenancy-isolation', 'data-migrations', 'idempotency'].includes(c.id));
const database = {
  needed: needsDb, connection: conn, suggested_name: suggestedDbName, name_pattern: cfg.db.name_pattern,
  bootstrap: cfg.db.bootstrap || (detected && detected.bootstrap) || null,
  drop: cfg.db.drop || (detected && detected.drop) || null,
  seed: cfg.db.seed || null,
  bootstrap_source: cfg.db.bootstrap ? 'config' : detected ? `detected: ${detected.file} (most recently changed of ${probeCandidates.length})` : null,
  alternatives: cfg.db.bootstrap ? [] : probeCandidates.slice(1, 5).map((c) => c.script),
};
if (needsDb && !database.bootstrap) warnings.push('database attacks selected but there is no way to create a disposable DB (set db.bootstrap in .bug-hunt.yaml); DB hypotheses will end up unproven');

// A plain URL: no shell or quoting metacharacters at all (healthchecks never need them).
const plainUrl = (s) => typeof s === 'string' && s.length < 500 && /^https?:\/\/[\p{L}\p{N}._~:/?#\[\]@!%+=,*&-]+$/u.test(s);
const probeUrl = (s) => (network && plainUrl(s) ? run('curl', ['-s', '-o', '/dev/null', '-m', '3', '-w', '%{http_code}', '--', s], root).startsWith('2') : null);
const stackYaml = read('.nybo/foundation/stack.yaml');
const healthcheck = cfg.app.healthcheck || (stackYaml.match(/healthcheck:\s*['"]?([^\n'"]+)/) || [])[1] || null;
const safeHealth = healthcheck && plainUrl(healthcheck) ? healthcheck : null;
if (healthcheck && !safeHealth) warnings.push('app.healthcheck is not a plain http(s) URL; ignored');
const appUp = safeHealth ? probeUrl(safeHealth) : null;
if (cfg.app.base_url && !plainUrl(cfg.app.base_url)) warnings.push('app.base_url is not a plain http(s) URL; ignored');
const services = (cfg.app.services || []).filter((s) => {
  const ok = /^[\w.-]+$/.test(s.name) && plainUrl(s.healthcheck);
  if (!ok) warnings.push(`service "${String(s.name).slice(0, 40)}": invalid name or healthcheck URL; ignored`);
  return ok;
}).map((s) => ({ name: s.name, healthcheck: s.healthcheck, up: probeUrl(s.healthcheck) }));
const authCfg = cfg.app.auth || {};
const envVarSet = (n) => /^[A-Z_][A-Z0-9_]*$/.test(n) && (!!process.env[n] || !!envAny[n]);
const auth = {
  storage_state: authCfg.storage_state || null,
  storage_state_exists: authCfg.storage_state ? exists(authCfg.storage_state) : null,
  setup_command: authCfg.setup_command || null,
  credential_env: (authCfg.credential_env || []).filter((n) => { const ok = /^[A-Z_][A-Z0-9_]*$/.test(n); if (!ok) warnings.push(`app.auth.credential_env: "${String(n).slice(0, 40)}" is not an env var name; ignored`); return ok; }).map((n) => ({ name: n, set: envVarSet(n) })),
  api_token_env: authCfg.api_token_env && /^[A-Z_][A-Z0-9_]*$/.test(authCfg.api_token_env) ? { name: authCfg.api_token_env, set: envVarSet(authCfg.api_token_env) } : null,
};
const configured = !!(auth.storage_state || auth.setup_command || auth.credential_env.length || auth.api_token_env);
const browser = {
  playwright_installed: exists('node_modules/.bin/playwright') || packages.some((p) => p.dir && fs.existsSync(path.join(root, p.dir, 'node_modules/.bin/playwright'))),
  browsers_cached: [path.join(os.homedir(), 'Library/Caches/ms-playwright'), path.join(os.homedir(), '.cache/ms-playwright'), process.env.PLAYWRIGHT_BROWSERS_PATH || ''].some((d) => d && fs.existsSync(d)),
};
const uiNeedsApp = categories.some((c) => ['web-responsive', 'web-a11y-states', 'design-conformance', 'web-state-data', 'web-forms', 'web-authz-routing'].includes(c.id));
if (uiNeedsApp && appUp && !configured) warnings.push('app is up but no app.auth is configured: browser probes can only reach public pages');
if (uiNeedsApp && appUp && services.some((s) => s.up === false)) warnings.push(`required services down: ${services.filter((s) => s.up === false).map((s) => s.name).join(', ')}`);
if (appUp && !cfg.app.isolated && categories.some((c) => ['http-contract', 'authz', 'web-forms', 'web-state-data'].includes(c.id))) warnings.push('the running app is NOT isolated (app.isolated: false): HTTP/browser probes must be read-only; write scenarios go to the disposable DB or stay unproven');

// The repo config defines shell commands. If the change under attack edits it, those commands come from the change.
const configChangedInDiff = changed.some((f) => /^(\.bug-hunt\.ya?ml|\.claude\/bug-hunt\.yaml)$/.test(f));
// Everything the run would execute, write to, exclude from git or delete because of the repo config.
const trustReview = configChangedInDiff ? {
  commands: { 'db.bootstrap': cfg.db.bootstrap || null, 'db.drop': cfg.db.drop || null, 'db.seed': cfg.db.seed || null, 'app.auth.setup_command': (cfg.app.auth || {}).setup_command || null },
  paths: { evidence_dir: cfg.evidence_dir, probe_dir_name: cfg.probe_dir_name, 'db.env_from': cfg.db.env_from, 'app.auth.storage_state': (cfg.app.auth || {}).storage_state || null, rules_sources: cfg.rules_sources },
  urls: { 'app.healthcheck': cfg.app.healthcheck || null, 'app.base_url': cfg.app.base_url || null, 'app.services': (cfg.app.services || []).map((x) => x && x.healthcheck) },
} : null;
if (configChangedInDiff) warnings.push('the change under attack modifies the bug-hunt repo config: show environment.trust_review (commands, paths, URLs) to the user and get confirmation before running anything');
if (!headInCheckout) warnings.push('the current checkout does not contain diff.head: manifests and rules were read from the checkout; rerun the profile inside a worktree at diff.head');
const handoff = cfg.handoff === 'auto' ? (hasNybo ? 'nybo-fix' : 'plain') : cfg.handoff;
const probeDirs = [...new Set(zsplit(git('ls-files', '-z')).filter((f) => /(^|\/)(probes?|drills?)\//.test(f)).map((f) => f.replace(/\/[^/]+$/, '')))].sort().slice(0, 5);
const evidenceBase = spec && spec.in_spec_evidence ? `${spec.dir}/evidence/bug-hunt` : cfg.evidence_dir;
const evidence = { base: evidenceBase, run_dir: `${evidenceBase}/${runId}`, probes_dir: `${evidenceBase}/${runId}/probes`, git_exclude: [`${evidenceBase}/`, `**/${cfg.probe_dir_name}/`] };

// ---------- 9. --init ----------
if (flag('init')) {
  const kinds = [...new Set(packages.flatMap((p) => p.kinds))];
  const pkg = (() => { try { return JSON.parse(read('package.json')); } catch { return {}; } })();
  const scripts = pkg.scripts || {};
  const devScript = String(scripts.dev || scripts.start || scripts['start:dev'] || '');
  let devPort = (devScript.match(/(?:-p|--port)[ =](\d{2,5})|PORT=(\d{2,5})/) || []).slice(1).find(Boolean) || null;
  if (!devPort && /\bnext (dev|start)\b/.test(devScript)) devPort = '3000';
  if (!devPort && /\bvite\b/.test(devScript)) devPort = '5173';
  const pwCfgFile = lsFiles('playwright.config.*', '*/playwright.config.*')[0];
  const pwCfg = pwCfgFile ? read(pwCfgFile) : '';
  const pwBase = (pwCfg.match(/baseURL:\s*(?:process\.env\.\w+\s*(?:\?\?|\|\|)\s*)?['"`](https?:\/\/[^'"`]+)['"`]/) || [])[1] || null;
  const pwState = (pwCfg.match(/storageState:\s*['"`]([^'"`]+)['"`]/) || [])[1] || null;
  const authSetups = lsFiles(':(glob)**/*auth*.setup.*', ':(glob)**/auth.setup.*', ':(glob)**/global-setup.*').slice(0, 3);
  const credVars = [...new Set(authSetups.flatMap((f) => (read(f).match(/process\.env\.([A-Z0-9_]*(?:EMAIL|USER|LOGIN|PASS|PASSWORD|TOKEN)[A-Z0-9_]*)/g) || []).map((m) => m.split('.')[2])))];
  const setupName = (pwCfg.match(/name:\s*['"`]([\w-]*setup[\w-]*)['"`]/i) || [])[1] || null;
  const setupProject = setupName ? `npx playwright test --project=${setupName}${pwCfgFile && pwCfgFile.includes('/') ? ` --config ${pwCfgFile}` : ''}` : null;
  // docker-compose services with published ports.
  const composeServices = [];
  for (const f of lsFiles('docker-compose*.yml', 'docker-compose*.yaml', 'compose.yml', 'compose.yaml')) {
    try { const y = parseYaml(read(f), f); for (const [name, s] of Object.entries((y && y.services) || {})) { const ports = ((s && s.ports) || []).map((p) => { const host = String(p).replace(/\/(tcp|udp)$/, '').replace(/:\d+$/, '').split(':').pop(); const d = String(p).match(/^\$\{\w+:-(\d+)\}:/); return d ? d[1] : host; }).filter((p) => /^\d+$/.test(p)); if (ports.length) composeServices.push({ name, ports, file: f }); } }
    catch { warnings.push(`${f}: could not parse (only simple compose files are read)`); }
  }
  // Nest: Swagger path + port default from main.ts files.
  let nestHealth = null;
  for (const f of lsFiles(':(glob)**/main.ts').filter((x) => !/node_modules/.test(x)).slice(0, 10)) {
    const t = read(f);
    const doc = (t.match(/SwaggerModule\.setup\(\s*['"`]([^'"`]+)['"`]/) || [])[1];
    const port = (t.match(/(?:PORT|port)[^\n]*?(?:\|\||\?\?)\s*['"`]?(\d{2,5})/) || [])[1];
    const health = /@Get\(\s*['"`]health['"`]\s*\)/.test(read(f.replace(/main\.ts$/, 'app.controller.ts'))) ? 'health' : null;
    if (port && (doc || health)) { nestHealth = `http://localhost:${port}/${health || doc}`; break; }
  }
  const publicRoute = ['app/(public)/login', 'app/login', 'src/app/login', 'src/app/(public)/login', 'pages/login.tsx', 'src/pages/login.tsx'].find((p) => exists(p) || exists(`${p}/page.tsx`)) ? '/login' : '/';
  const webBase = pwBase || (devPort ? `http://localhost:${devPort}` : null);
  const proposedHealth = (stackYaml.match(/healthcheck:\s*['"]?([^\n'"]+)/) || [])[1] || (kinds.includes('backend') && !kinds.includes('web') ? nestHealth : null) || (webBase ? `${webBase.replace(/\/$/, '')}${publicRoute}` : nestHealth);
  // App services: prefer the port/health route the app itself declares (apps/<name>/src/main.ts, <NAME>_PORT in
  // .env.example/.env) over the docker-compose published port.
  const envExample = { ...readEnv(path.join(root, '.env.example')), ...env };
  const otherServices = composeServices.filter((s) => !/db|mysql|maria|postgres|redis|mongo|minio|rabbit|kafka|zookeeper|elastic|mailhog|mailpit/i.test(s.name)).map((s) => {
    const main = [`apps/${s.name}/src/main.ts`, `${s.name}/src/main.ts`, `services/${s.name}/src/main.ts`].find(exists);
    const mt = main ? read(main) : '';
    const port = envExample[`${s.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PORT`] || (mt.match(/(?:PORT|port)[^\n]*?(?:\|\||\?\?)\s*['"`]?(\d{2,5})/) || [])[1] || s.ports[0];
    const doc = (mt.match(/SwaggerModule\.setup\(\s*['"`]([^'"`]+)['"`]/) || [])[1] || '';
    return { name: s.name, ports: [port], path: doc };
  });
  const q = (s) => JSON.stringify(s);
  const proposal = {};
  const set = (p, v, comment) => { if (v === null || v === undefined || (Array.isArray(v) && !v.length)) return; proposal[p] = { v, comment }; };
  set('language', cfg.language === 'auto' ? 'auto' : cfg.language);
  if (packages.some((p) => p.frameworks.includes('db')) || database.bootstrap) {
    set('db.disposable_prefix', cfg.db.disposable_prefix); set('db.name_pattern', cfg.db.name_pattern);
    set('db.bootstrap', database.bootstrap || '', database.bootstrap ? (database.alternatives.length ? `other probes with --bootstrap: ${database.alternatives.join(', ')}` : null) : 'TODO: command that clones the schema into {name}; empty = no DB probes');
    set('db.drop', database.drop || '', database.drop ? null : 'TODO: command that drops {name}');
    set('db.env_from', cfg.db.env_from);
  }
  set('app.healthcheck', proposedHealth || '', proposedHealth ? null : 'TODO: URL that answers 2xx when the app runs locally');
  set('app.base_url', webBase);
  set('app.isolated', false, 'true only if the running app uses the disposable DB');
  if (pwState) set('app.auth.storage_state', pwState, 'Playwright storageState with a logged-in session');
  if (setupProject) set('app.auth.setup_command', setupProject);
  if (credVars.length) set('app.auth.credential_env', credVars, 'env var NAMES only');
  const svcList = otherServices.filter((s) => `http://localhost:${s.ports[0]}/${s.path}` !== proposedHealth);
  if (svcList.length) proposal['app.services'] = { v: svcList.map((s) => ({ name: s.name, healthcheck: `http://localhost:${s.ports[0]}/${s.path}` })), comment: svcList.some((s) => !s.path) ? 'from docker-compose; set a path that answers 2xx where it is "/"' : 'from docker-compose + each app\'s main.ts' };
  if (kinds.includes('web') || kinds.includes('mobile')) {
    const extra = viewports.filter((v) => !(cfg.responsive.viewports || []).includes(v));
    set('responsive.viewports', viewports, extra.length ? `includes widths repeated in repo rules: ${extra.join(', ')}` : null);
    if (designSources.length || designTokens.length || detectedLibs.length) {
      if (designSources.length) set('design.sources', designSources.slice(0, 5), 'detected design docs');
      if (designTokens.length) set('design.tokens', designTokens.slice(0, 5), 'detected token files');
      if (detectedLibs.length) set('design.component_library', detectedLibs.join(', '));
    }
  }
  set('handoff', cfg.handoff);
  // Non-destructive: with an existing repo config, propose only keys it does not have yet.
  const hasKey = (p) => repoConfig && p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), repoConfig) !== undefined;
  const keys = Object.keys(proposal).filter((p) => !hasKey(p));
  const tree = {};
  for (const p of keys) { const parts = p.split('.'); let o = tree; parts.slice(0, -1).forEach((k) => { o[k] = o[k] || {}; o = o[k]; }); o[parts[parts.length - 1]] = proposal[p]; }
  const emit = (o, ind) => Object.entries(o).flatMap(([k, val]) => {
    const pad = ' '.repeat(ind);
    if (val && Object.prototype.hasOwnProperty.call(val, 'v')) {
      const c = val.comment ? `   # ${val.comment}` : '';
      if (Array.isArray(val.v) && val.v.some((x) => x && typeof x === 'object')) return [`${pad}${k}:${c}`, ...val.v.flatMap((m) => Object.entries(m).map(([mk, mv], ix) => `${pad}  ${ix === 0 ? '- ' : '  '}${mk}: ${q(mv)}`))];
      const vv = Array.isArray(val.v) ? `[${val.v.map((x) => (typeof x === 'number' ? x : q(x))).join(', ')}]` : (typeof val.v === 'string' ? q(val.v) : String(val.v));
      return [`${pad}${k}: ${vv}${c}`];
    }
    return [`${pad}${k}:`, ...emit(val, ind + 2)];
  });
  if (flag('merge') && repoConfigPath) {
    // Insert each missing key into the existing text, under its deepest existing parent block.
    const lines = read(repoConfigPath).replace(/\s+$/, '').split('\n');
    const findBlock = (pathKeys) => { // returns { line, indent, end } of the block for pathKeys, or null
      let from = 0; let to = lines.length; let indent = -2; let found = null;
      for (const k of pathKeys) {
        const want = indent + 2; found = null;
        for (let li = from; li < to; li++) { const m = lines[li].match(/^( *)([^\s#:][^:]*?):(\s|$)/); if (m && m[1].length === want && m[2].replace(/^["']|["']$/g, '') === k) { found = li; break; } }
        if (found === null) return null;
        let end = found + 1; while (end < to && (lines[end].trim() === '' || lines[end].trim().startsWith('#') || lines[end].match(/^ */)[0].length > want)) end++;
        while (end > found + 1 && lines[end - 1].trim() === '') end--;
        from = found + 1; to = end; indent = want;
      }
      return { line: found, indent, end: to };
    };
    for (const p of keys) {
      const parts = p.split('.'); let depth = parts.length - 1; let block = null;
      while (depth > 0 && !(block = findBlock(parts.slice(0, depth)))) depth--;
      const sub = {}; let o = sub; parts.slice(depth, -1).forEach((k) => { o[k] = o[k] || {}; o = o[k]; }); o[parts[parts.length - 1]] = proposal[p];
      const text = emit(sub, depth > 0 ? block.indent + 2 : 0);
      if (depth > 0) lines.splice(block.end, 0, ...text); else lines.push('', ...text);
    }
    const merged = `${lines.join('\n')}\n`;
    try { parseYaml(merged, 'merged'); } catch (e) {
      process.stderr.write(`bug-hunt init: cannot merge into ${repoConfigPath} automatically (${e.message}); add these keys by hand:\n`);
      process.stdout.write(`${emit(tree, 0).join('\n')}\n`);
      process.exit(3);
    }
    process.stdout.write(merged);
    process.exit(0);
  }
  const header = repoConfigPath
    ? [`# Keys missing from ${repoConfigPath}. Do NOT append this block as-is (sections would repeat): run with --init --merge to get the full file with these keys inserted, keeping yours and your comments.`]
    : ['# bug-hunt config for this repo (share it with the team). Every key is optional; defaults live in the skill\'s config/defaults.yaml.'];
  header.push(`# Detected: ${kinds.join(', ') || 'no known stack'}${hasNybo ? ' + nybo' : ''}${workspaces.length ? ` · workspaces: ${workspaces.join(', ')}` : ''}${devPort ? ` · dev port ${devPort}` : ''}${pwCfgFile ? ` · ${pwCfgFile}` : ''}`);
  process.stdout.write(`${[...header, ...(keys.length ? emit(tree, 0) : ['# nothing to add'])].join('\n')}\n`);
  process.exit(0);
}

// ---------- 10. Output ----------
const agentsDir = [path.join(skillDir, 'agents'), path.resolve(skillDir, '..', '..', 'agents')].find((d) => fs.existsSync(d)) || null;
console.log(JSON.stringify({
  version: '1.1.0', root, skill_dir: skillDir, run_id: runId,
  paths: { references: path.join(skillDir, 'references'), agents: agentsDir },
  config: { sources: configSources, repo_file: repoConfigPath, language: cfg.language, models: cfg.models, budgets, handoff, probe_dir_name: cfg.probe_dir_name, deep },
  spec, evidence,
  diff: { source: diffSource, base, head: headIsWorktree ? 'WORKTREE' : head, head_sha: headSha || null, worktree: headIsWorktree, files: changed.length, changed, skipped_for_signals: skippedForSignals, checkout_contains_head: headInCheckout },
  packages, workspaces, surfaces: Object.fromEntries(Object.entries(surfaces).map(([k, v]) => [k, v.length])), surface_files: surfaces,
  rule_files: ruleFiles.slice(0, 200),
  responsive: { viewports, min_touch_target_px: cfg.responsive.min_touch_target_px, tailwindScreens, cssBreakpoints, rules: responsiveRules.slice(0, 60).map(({ rank, ...r }) => r) },
  design, mobile: { small_ios_pt: cfg.mobile.small_ios_pt, small_android_dp: cfg.mobile.small_android_dp },
  environment: { database, app: { healthcheck: safeHealth, base_url: plainUrl(cfg.app.base_url) ? cfg.app.base_url : null, up: appUp, isolated: !!cfg.app.isolated, services, auth, browser }, probeDirs, hasNybo, config_changed_in_diff: configChangedInDiff, trust_review: trustReview },
  code_files_changed: codeChanged.length, categories, batches, warnings,
}, null, 2));
