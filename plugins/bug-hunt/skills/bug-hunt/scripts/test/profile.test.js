// Run: node --test <skill_dir>/scripts/test/profile.test.js   (Node ≥ 18, no dependencies)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseYaml, merge } = require('../lib/config');

const PROFILE = path.resolve(__dirname, '..', 'profile.js');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(dir, files) {
  for (const [f, content] of Object.entries(files)) {
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}
// A throwaway git repo: `baseFiles` committed first, then `changeFiles` committed as the change under test.
const created = [];
process.on('exit', () => { for (const d of created) fs.rmSync(d, { recursive: true, force: true }); });
function makeRepo(baseFiles, changeFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bughunt-fx-'));
  created.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'fixture@example.com'); git(dir, 'config', 'user.name', 'fixture');
  write(dir, baseFiles); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, changeFiles); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'change');
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD') };
}
function profile(repo, extra = [], { userConfig } = {}) {
  const uc = userConfig || path.join(repo.dir, '.no-user-config.yaml');
  const out = execFileSync('node', [PROFILE, '--repo', repo.dir, '--base', repo.base, '--head', repo.head, '--no-network', '--user-config', uc, ...extra], { encoding: 'utf8' });
  return extra.includes('--init') ? out : JSON.parse(out);
}
const ids = (p) => p.categories.map((c) => c.id);
const kinds = (p) => [...new Set(p.packages.flatMap((x) => x.kinds))];

const BACKEND_CODE = `
export class StockService {
  async adjust(tenantId: number, productId: number, qty: number, amount: number) {
    return this.dataSource.transaction(async (tx) => {
      const row = await tx.query('SELECT onHand FROM stock WHERE tenantId = ? AND productId = ? FOR UPDATE', [tenantId, productId]);
      const total = row.onHand + qty; const cost = amount / total; const price = Math.round(cost * 100);
      await tx.query('UPDATE stock SET onHand = ?, averageCost = ? WHERE tenantId = ? AND productId = ?', [total, price, tenantId, productId]);
      // lock released by transaction; inventory quantity and balance updated
    });
  }
}
`;

test('yaml subset parser and merge', () => {
  const y = parseYaml(`# c\nlanguage: es # inline\nbudgets:\n  hunter_minutes: 20\nlist:\n  - "a b"\n  - 3\ninline: [320, 'x', true]\nempty: ""\nnested:\n  deeper:\n    k: v\n`);
  assert.deepEqual(y, { language: 'es', budgets: { hunter_minutes: 20 }, list: ['a b', 3], inline: [320, 'x', true], empty: '', nested: { deeper: { k: 'v' } } });
  assert.deepEqual(merge({ a: { b: 1, c: 2 }, l: [1] }, { a: { c: 3 }, l: [9] }), { a: { b: 1, c: 3 }, l: [9] });
});

test('NestJS backend: surfaces, data categories, DB connection and disposable-DB probe detection', () => {
  const repo = makeRepo({
    'package.json': { scripts: { 'probe:stock': 'node scripts/run.cjs libs/probes/stock-db.probe.ts' }, dependencies: { '@nestjs/core': '10', typeorm: '0.3', mysql2: '3' }, devDependencies: { jest: '29', supertest: '6' } },
    'pnpm-lock.yaml': '',
    '.env': 'DB_HOST=localhost\nDB_PORT=3307\nDB_USER=app\nDB_PASSWORD=secret\nDB_NAME=appdb\n',
    'libs/probes/stock-db.probe.ts': 'const name = process.env.PROBE_DB_NAME; const port = process.env.PROBE_DB_PORT; const src = process.env.PROBE_SOURCE_DB;\n// --bootstrap clones, --drop removes\n',
    'src/inventory/stock.service.ts': 'export class StockService {}\n',
  }, { 'src/inventory/stock.service.ts': BACKEND_CODE });
  const p = profile(repo);
  assert.deepEqual(kinds(p), ['backend']);
  assert.ok(p.surfaces.backend >= 1);
  for (const c of ['concurrency', 'money-stock-invariants', 'tenancy-isolation', 'edge-inputs-errors']) assert.ok(ids(p).includes(c), c);
  assert.equal(p.batches[0].id, 'backend-data');
  const db = p.environment.database;
  assert.equal(db.needed, true);
  assert.equal(db.connection.port, '3307'); assert.equal(db.connection.source, 'appdb'); assert.equal(db.connection.password_set, true);
  assert.match(db.bootstrap, /^PROBE_DB_NAME=\{name\} PROBE_DB_PORT=\{port\} PROBE_SOURCE_DB=\{source\} pnpm run probe:stock -- --bootstrap$/);
  assert.match(db.drop, /--drop$/);
  assert.match(db.suggested_name, /^drill_bh_\d{12}$/);
  assert.equal(p.config.handoff, 'plain');
  assert.equal(p.evidence_dir, '.bug-hunt');
});

test('Next.js + Tailwind v4: web surfaces, responsive rules from the repo, viewports from repeated mentions', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { next: '15', 'react-dom': '19', tailwindcss: '4' }, devDependencies: { vitest: '2', '@playwright/test': '1' } },
    'app/globals.css': '@import "tailwindcss";\n@theme { --breakpoint-xs: 30rem; }\n',
    'CLAUDE.md': '# Rules\n- Every screen is checked at 375 px and 390 px wide in the browser.\n- Dialogs must not overflow at 390 px on mobile.\n- API thumbnails are 320 px WebP.\n',
    'app/orders/page.tsx': 'export default function Page() { return null }\n',
  }, {
    'app/orders/page.tsx': `import { useForm } from 'react-hook-form';\nexport default function Page() {\n  const form = useForm(); const onSubmit = form.handleSubmit(() => fetch('/api/orders'));\n  return <form onSubmit={onSubmit}><input {...form.register('qty')} /><input {...form.register('note')} /><button>Save</button></form>;\n}\n`,
  });
  const p = profile(repo);
  assert.deepEqual(kinds(p), ['web']);
  for (const c of ['web-state-data', 'web-forms', 'web-responsive', 'web-a11y-states']) assert.ok(ids(p).includes(c), c);
  assert.ok(!ids(p).some((c) => c.startsWith('mobile-')));
  assert.match(p.responsive.tailwindScreens, /breakpoint-xs/);
  assert.ok(p.responsive.viewports.includes(390), 'width repeated in rules is added');
  assert.ok(!p.responsive.rules.some((r) => /WebP/.test(r.text)), 'non-layout px mentions are ignored');
  assert.deepEqual(p.batches.map((b) => b.id), ['web', 'web-ui']);
});

test('Expo / React Native: mobile surfaces with permissions and navigation', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { expo: '51', 'react-native': '0.74' }, devDependencies: { 'jest-expo': '51' } },
    'app.json': { expo: { name: 'demo' } },
    'src/screens/Scan.tsx': 'export const Scan = () => null;\n',
  }, {
    'src/screens/Scan.tsx': `import { useCameraPermissions } from 'expo-camera';\nimport { useNavigation } from '@react-navigation/native';\nexport const Scan = () => {\n  const [permission, requestPermission] = useCameraPermissions(); const navigation = useNavigation();\n  if (!permission?.granted) requestPermission();\n  navigation.navigate('Result'); // camera permission then navigate\n  return null;\n};\n`,
  });
  const p = profile(repo);
  assert.ok(kinds(p).includes('mobile'));
  assert.equal(p.surfaces.web, 0);
  for (const c of ['mobile-platform-layout', 'mobile-lifecycle-offline', 'mobile-permissions', 'mobile-navigation-deeplinks']) assert.ok(ids(p).includes(c), c);
  assert.equal(p.mobile.small_ios_pt, '320x568');
});

test('Flutter: dart changes are mobile', () => {
  const repo = makeRepo({ 'pubspec.yaml': 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n', 'lib/main.dart': 'void main() {}\n' },
    { 'lib/main.dart': 'import "package:flutter/material.dart";\nvoid main() => runApp(const MaterialApp(home: Scaffold()));\n' });
  const p = profile(repo);
  assert.ok(p.packages.some((x) => x.frameworks.includes('flutter')));
  assert.ok(p.surfaces.mobile >= 1);
  assert.ok(ids(p).includes('mobile-platform-layout'));
});

test('Capacitor hybrid app: web UI is attacked as web AND mobile', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { 'react-dom': '18', '@capacitor/core': '6' }, devDependencies: { vitest: '2' } },
    'capacitor.config.ts': 'export default { appId: "x" };\n',
    'src/App.tsx': 'export const App = () => null;\n',
  }, { 'src/App.tsx': 'export const App = () => <main className="w-[420px]"><h1>Orders</h1></main>;\n' });
  const p = profile(repo);
  assert.ok(p.surfaces.web >= 1 && p.surfaces.mobile >= 1);
  assert.ok(ids(p).includes('web-responsive') && ids(p).includes('mobile-platform-layout'));
});

test('Django backend: authz and tenancy from python code', () => {
  const repo = makeRepo({ 'requirements.txt': 'django==5.0\npytest\n', 'app/views.py': 'pass\n' }, {
    'app/views.py': 'from django.contrib.auth.decorators import permission_required\n@permission_required("orders.view")\ndef orders(request, tenant_id):\n    # permission check, role and tenant filter, session auth\n    return Order.objects.filter(tenant_id=tenant_id, organization_id=request.user.organization_id)\n',
  });
  const p = profile(repo);
  assert.deepEqual(kinds(p), ['backend']);
  assert.ok(ids(p).includes('authz') && ids(p).includes('tenancy-isolation'));
});

test('config layering: repo > user > defaults; categories.disable; --deep budgets', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { '@nestjs/core': '10' } },
    '.bug-hunt.yaml': 'language: en\nbudgets:\n  hunter_minutes: 20\ncategories:\n  disable: [edge-inputs-errors]\nhandoff: plain\n',
    'src/a.service.ts': 'x\n',
  }, { 'src/a.service.ts': BACKEND_CODE });
  const userCfg = path.join(repo.dir, 'user.yaml');
  fs.writeFileSync(userCfg, 'language: es\nmodels:\n  verifier: opus\n');
  const p = profile(repo, ['--deep'], { userConfig: userCfg });
  assert.equal(p.config.language, 'en', 'repo wins over user');
  assert.equal(p.config.models.verifier, 'opus', 'user wins over defaults');
  assert.equal(p.config.budgets.hunter_minutes, 30, '20 × deep 1.5');
  assert.equal(p.config.repo_file, '.bug-hunt.yaml');
  assert.ok(!ids(p).includes('edge-inputs-errors'));
});

test('nybo spec adapter: evidence inside the spec and nybo-fix hand-off', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { '@nestjs/core': '10' } },
    '.nybo/plans/stock-fix/status.yaml': 'feature: stock-fix\nstatus: ready\nbranch: fix/stock\n',
    '.nybo/plans/stock-fix/spec.md': '# Stock fix\nInvariant: on-hand × average == Σ kardex value.\n',
    'src/a.service.ts': 'x\n',
  }, { 'src/a.service.ts': BACKEND_CODE });
  const p = profile(repo, ['--spec', 'stock-fix']);
  assert.equal(p.spec.adapter, 'nybo');
  assert.equal(p.evidence_dir, '.nybo/plans/stock-fix/evidence/bug-hunt');
  assert.equal(p.config.handoff, 'nybo-fix');
});

test('--init proposes a repo config with detected values and TODOs for unknowns', () => {
  const repo = makeRepo({
    'package.json': { scripts: { 'probe:x': 'node run.cjs probes/x.probe.ts' }, dependencies: { '@nestjs/core': '10' } },
    'probes/x.probe.ts': 'process.env.PROBE_DB_NAME; // --bootstrap / --drop\n',
    'src/a.ts': 'x\n',
  }, { 'src/a.ts': 'y\n' });
  const out = profile(repo, ['--init']);
  assert.match(out, /bootstrap: "PROBE_DB_NAME=\{name\} npm run probe:x -- --bootstrap"/);
  assert.match(out, /healthcheck: "" {2}# TODO/);
  assert.doesNotThrow(() => parseYaml(out), 'the proposal is valid YAML for the reader');
});

test('security: values from spec metadata, config, flags and .env never reach a shell', () => {
  const marker = fs.mkdtempSync(path.join(os.tmpdir(), 'bughunt-pwn-'));
  created.push(marker);
  const repo = makeRepo({
    'package.json': { dependencies: { '@nestjs/core': '10' } },
    '.nybo/plans/evil/status.yaml': `status: ready\nbranch: x;touch ${marker}/p1\n`,
    '.bug-hunt.yaml': `rules_sources: ["x' ; touch ${marker}/p2 ; echo '"]\napp:\n  healthcheck: "http://x/';touch ${marker}/p4;'"\n`,
    '.env': `DB_PORT=3306;touch ${marker}/p5\nDB_NAME=app\`touch ${marker}/p6\`\n`,
    'src/a.ts': 'x\n',
  }, { 'src/a.ts': 'y\n' });
  const out = execFileSync('node', [PROFILE, '--repo', repo.dir, '--spec', 'evil', '--base', `HEAD;touch ${marker}/p3`, '--head', 'HEAD', '--no-network', '--user-config', path.join(repo.dir, 'none.yaml')], { encoding: 'utf8' });
  const p = JSON.parse(out);
  assert.deepEqual(fs.readdirSync(marker), [], 'no payload executed');
  assert.ok(p.warnings.some((w) => /not a valid ref/.test(w)));
  assert.ok(p.warnings.some((w) => /healthcheck is not a plain/.test(w)));
  assert.equal(p.environment.database.connection.port, null);
  assert.equal(p.environment.database.connection.source, null);
});

test('security: a change that edits .bug-hunt.yaml is flagged', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { '@nestjs/core': '10' } }, 'src/a.ts': 'x\n' },
    { '.bug-hunt.yaml': 'db:\n  bootstrap: "rm -rf ~"\n', 'src/a.ts': 'y\n' });
  const p = profile(repo);
  assert.equal(p.environment.config_changed_in_diff, true);
  assert.ok(p.warnings.some((w) => /modifies the bug-hunt repo config/.test(w)));
});
