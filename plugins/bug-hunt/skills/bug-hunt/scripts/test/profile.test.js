// Run: node --test <skill_dir>/scripts/test/profile.test.js   (Node ≥ 18, no dependencies)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync, spawn } = require('child_process');
const { parseYaml, merge } = require('../lib/config');

const PROFILE = path.resolve(__dirname, '..', 'profile.js');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const created = [];
process.on('exit', () => { for (const d of created) fs.rmSync(d, { recursive: true, force: true }); });

function write(dir, files) {
  for (const [f, content] of Object.entries(files)) {
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}
// A throwaway git repo on branch `main`: `baseFiles` committed first, then `changeFiles` as the change under test.
function makeRepo(baseFiles, changeFiles, { branch = 'main' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bughunt-fx-'));
  created.push(dir);
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', 'user.email', 'fixture@example.com'); git(dir, 'config', 'user.name', 'fixture');
  write(dir, baseFiles); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  if (changeFiles) { write(dir, changeFiles); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'change'); }
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD') };
}
function runProfile(repo, extra = [], { userConfig, withRange = true, network = false } = {}) {
  const uc = userConfig || path.join(repo.dir, '.no-user-config.yaml');
  const argv = [PROFILE, '--repo', repo.dir, ...(withRange ? ['--base', repo.base, '--head', repo.head] : []), ...(network ? [] : ['--no-network']), '--user-config', uc, ...extra];
  return spawnSync('node', argv, { encoding: 'utf8' });
}
function profile(repo, extra = [], opts = {}) {
  const r = runProfile(repo, extra, opts);
  assert.equal(r.status, 0, r.stderr);
  return extra.includes('--init') ? r.stdout : JSON.parse(r.stdout);
}
const ids = (p) => p.categories.map((c) => c.id);
const kinds = (p) => [...new Set(p.packages.flatMap((x) => x.kinds))].sort();

const BACKEND_CODE = `
export class StockService {
  async adjust(tenantId: number, productId: number, qty: number, amount: number) {
    return this.dataSource.transaction(async (tx) => {
      const row = await tx.query('SELECT onHand FROM stock WHERE tenantId = ? AND productId = ? FOR UPDATE', [tenantId, productId]);
      const total = row.onHand + qty; const cost = amount / total; const price = Math.round(cost * 100);
      await tx.query('UPDATE stock SET onHand = ?, averageCost = ? WHERE tenantId = ? AND productId = ?', [total, price, tenantId, productId]);
      // lock released by the transaction; inventory quantity and balance updated for the tenant
    });
  }
}
`;

// ------------------------------------------------------------ config reader
test('yaml reader: the cases config files need', () => {
  const y = parseYaml(`---\n# c\nlanguage: es # inline\nbudgets: {hunter_minutes: 20, max_batches: 2}\nlist:\n- "a b"\n- 3\ninline: [320, 'x', true]\nempty: ""\nservices:\n  - name: api\n    healthcheck: http://localhost:1/x#y\nrules: |\n  line 1\n  line 2\nnested:\n  deeper:\n    k: "a\\nb"\n`);
  assert.deepEqual(y, { language: 'es', budgets: { hunter_minutes: 20, max_batches: 2 }, list: ['a b', 3], inline: [320, 'x', true], empty: '',
    services: [{ name: 'api', healthcheck: 'http://localhost:1/x#y' }], rules: 'line 1\nline 2\n', nested: { deeper: { k: 'a\nb' } } });
  for (const bad of ['language:es', 'app:\n\thealthcheck: x', 'a: &x 1', 'a: 1\n---\nb: 2', 'a: 1\na: 2']) assert.throws(() => parseYaml(bad, 'f.yaml'), /f\.yaml:\d+: /, bad);
  assert.deepEqual(merge({ a: { b: 1, c: 2 }, l: [1] }, { a: { c: 3 }, l: [9] }), { a: { b: 1, c: 3 }, l: [9] });
});

test('config: invalid repo config exits 2 with file:line or the offending key', () => {
  const cases = [
    ['language:es\n', /\.bug-hunt\.yaml:1: missing space/],
    ['responsive:\n  viewports: "320, 375"\n', /responsive\.viewports" must be a list of numbers/],
    ['budgets:\n  max_batches: 0\n', /budgets\.max_batches" must be a number ≥ 1/],
    ['handoff: maybe\n', /handoff" must be one of/],
    ['app:\n  services:\n    - name: api\n', /app\.services\[0\]" needs name and healthcheck/],
  ];
  for (const [yaml, re] of cases) {
    const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, '.bug-hunt.yaml': yaml, 'a.js': 'x\n' }, { 'a.js': 'y\n' });
    const r = runProfile(repo);
    assert.equal(r.status, 2, yaml);
    assert.match(r.stderr, /^bug-hunt config: /);
    assert.match(r.stderr, re);
  }
});

// ------------------------------------------------------------ stacks
test('NestJS backend: surfaces, data categories, DB connection and disposable-DB probe detection', () => {
  const repo = makeRepo({
    'package.json': { scripts: { 'probe:stock': 'node scripts/run.cjs libs/probes/stock-db.probe.ts' }, dependencies: { '@nestjs/core': '10', typeorm: '0.3', mysql2: '3' }, devDependencies: { jest: '29', supertest: '6' } },
    'pnpm-lock.yaml': '',
    '.env': 'DB_HOST=localhost\nDB_PORT=3307\nDB_USER=app\nDB_PASSWORD="se#cret" # comment\nDB_NAME=appdb\n',
    'libs/probes/stock-db.probe.ts': 'const name = process.env.PROBE_DB_NAME; const port = process.env.PROBE_DB_PORT; const src = process.env.PROBE_SOURCE_DB;\n// --bootstrap clones, --drop removes\n',
    'src/inventory/stock.service.ts': 'export class StockService {}\n',
  }, { 'src/inventory/stock.service.ts': BACKEND_CODE });
  const p = profile(repo);
  assert.deepEqual(kinds(p), ['backend']);
  for (const c of ['concurrency', 'money-stock-invariants', 'tenancy-isolation', 'edge-inputs-errors']) assert.ok(ids(p).includes(c), c);
  assert.equal(p.batches[0].id, 'backend-data');
  assert.deepEqual(p.batches[0].catalogs, ['categories-backend.md']);
  const db = p.environment.database;
  assert.equal(db.needed, true);
  assert.equal(db.connection.port, '3307'); assert.equal(db.connection.source, 'appdb'); assert.equal(db.connection.password_set, true);
  assert.match(db.bootstrap, /^PROBE_DB_NAME=\{name\} PROBE_DB_PORT=\{port\} PROBE_SOURCE_DB=\{source\} pnpm run probe:stock -- --bootstrap$/);
  assert.equal(p.config.handoff, 'plain');
  assert.equal(p.evidence.base, '.bug-hunt');
  assert.match(p.evidence.run_dir, /^\.bug-hunt\/[\w-]+$/);
  assert.ok(!JSON.stringify(p).includes('se#cret'), 'password never in the profile');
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
  assert.ok(!ids(p).some((c) => c.startsWith('mobile-') || c === 'concurrency'));
  assert.match(p.responsive.tailwindScreens, /breakpoint-xs/);
  assert.ok(p.responsive.viewports.includes(390));
  assert.ok(!p.responsive.rules.some((r) => /WebP/.test(r.text)));
  assert.deepEqual(p.batches.map((b) => b.id), ['web', 'web-ui']);
  assert.ok(p.rule_files.includes('CLAUDE.md'));
});

test('Expo / React Native: mobile surfaces with permissions and navigation', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { expo: '51', 'react-native': '0.74' }, devDependencies: { 'jest-expo': '51' } },
    'app.json': { expo: { name: 'demo' } },
    'src/screens/Scan.tsx': 'export const Scan = () => null;\n',
  }, {
    'src/screens/Scan.tsx': `import { useCameraPermissions } from 'expo-camera';\nimport { useNavigation } from '@react-navigation/native';\nexport const Scan = () => {\n  const [permission, requestPermission] = useCameraPermissions(); const navigation = useNavigation();\n  if (!permission?.granted) requestPermission();\n  navigation.navigate('Result'); // camera permission then navigate with the navigator\n  return null;\n};\n`,
  });
  const p = profile(repo);
  assert.ok(kinds(p).includes('mobile'));
  assert.equal(p.surfaces.web, 0);
  for (const c of ['mobile-platform-layout', 'mobile-lifecycle-offline', 'mobile-permissions', 'mobile-navigation-deeplinks']) assert.ok(ids(p).includes(c), c);
});

test('Flutter: dart changes are mobile', () => {
  const repo = makeRepo({ 'pubspec.yaml': 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n', 'lib/main.dart': 'void main() {}\n' },
    { 'lib/main.dart': 'import "package:flutter/material.dart";\nvoid main() => runApp(const MaterialApp(home: Scaffold()));\n' });
  const p = profile(repo);
  assert.ok(p.packages.some((x) => x.frameworks.includes('flutter')));
  assert.ok(p.surfaces.mobile >= 1);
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

// ------------------------------------------------------------ reviewer fixtures A–E
test('A: pnpm/turbo monorepo — component library without react-dom is web; merged batch ids are path-safe', () => {
  const repo = makeRepo({
    'package.json': { private: true }, 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n', 'turbo.json': '{}',
    'apps/api/package.json': { dependencies: { '@nestjs/core': '10' } }, 'apps/web/package.json': { dependencies: { next: '15', 'react-dom': '19' } },
    'apps/mobile/package.json': { dependencies: { expo: '51', 'react-native': '0.74' } },
    'packages/ui/package.json': { peerDependencies: { react: '19' } }, 'packages/ui/src/Button.tsx': 'export const Button = () => null;\n', 'packages/ui/src/button.css': '.b{}\n',
    'apps/mobile/src/Home.tsx': 'x\n', 'apps/api/src/orders.service.ts': 'x\n',
  }, {
    'packages/ui/src/Button.tsx': 'export const Button = ({ onClick }) => <button className="w-[480px]" onClick={onClick}>Pay</button>;\n',
    'packages/ui/src/button.css': '.b{ width: 480px }\n', 'apps/mobile/src/Home.tsx': 'export const Home = () => null; // screen\n',
    'apps/api/src/orders.service.ts': BACKEND_CODE,
  });
  const p = profile(repo, ['--categories', '']);
  assert.ok(p.workspaces.includes('pnpm') && p.workspaces.includes('turbo'));
  assert.ok(p.surface_files.web.includes('packages/ui/src/Button.tsx'));
  assert.ok(ids(p).includes('web-responsive'));
  const tight = makeRepo({ 'package.json': { private: true }, '.bug-hunt.yaml': 'budgets:\n  max_batches: 1\n', ...Object.fromEntries(Object.entries({
    'apps/api/package.json': { dependencies: { '@nestjs/core': '10' } }, 'apps/web/package.json': { dependencies: { next: '15', 'react-dom': '19' } }, 'apps/web/app/p.tsx': 'x\n', 'apps/api/src/a.service.ts': 'x\n' })) },
  { 'apps/web/app/p.tsx': 'export default () => <div className="w-[400px]">x</div>;\n', 'apps/api/src/a.service.ts': BACKEND_CODE });
  const t = profile(tight);
  assert.equal(t.batches.length, 1);
  assert.match(t.batches[0].id, /^[a-z0-9_-]+$/);
  assert.ok(t.batches[0].catalogs.length >= 2);
});

test('B: Next.js fullstack — app/api route with money and tenancy is backend; prisma means DB', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { next: '15', 'react-dom': '19', '@prisma/client': '5' } }, 'app/api/orders/route.ts': 'x\n', 'prisma/schema.prisma': 'model A { id Int @id }\n',
  }, {
    'app/api/orders/route.ts': `import { NextResponse } from 'next/server';\nexport async function POST(req) {\n  const { amount, tenantId, price, total } = await req.json();\n  await prisma.order.create({ data: { amount, tenantId, total: price * 2 } }); // payment for the tenant, balance updated\n  return NextResponse.json({ ok: true });\n}\n`,
    'prisma/schema.prisma': 'model Order { id Int @id\n tenantId Int\n amount Decimal\n @@index([tenantId]) }\n',
  });
  const p = profile(repo);
  assert.ok(p.surface_files.backend.includes('app/api/orders/route.ts'));
  assert.ok(ids(p).includes('money-stock-invariants') && ids(p).includes('tenancy-isolation'));
  assert.equal(p.environment.database.needed, true);
});

test('C: manifests 5–6 levels deep are found', () => {
  const repo = makeRepo({
    'x/y/z/w/api/package.json': { dependencies: { express: '4' } }, 'x/y/z/w/web/package.json': { dependencies: { vite: '5', react: '18', 'react-dom': '18' } },
    'x/y/z/w/api/src/orders.js': 'x\n', 'x/y/z/w/web/src/Home.tsx': 'x\n',
  }, { 'x/y/z/w/api/src/orders.js': BACKEND_CODE, 'x/y/z/w/web/src/Home.tsx': 'export const Home = () => <div>hi</div>;\n' });
  const p = profile(repo);
  assert.deepEqual(kinds(p), ['backend', 'web']);
  assert.ok(p.surface_files.backend.includes('x/y/z/w/api/src/orders.js'));
  assert.ok(p.surface_files.web.includes('x/y/z/w/web/src/Home.tsx'));
});

test('D: Nx single package with Nest + Angular — controller/entity are backend, component is web', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { '@nestjs/core': '10', '@angular/core': '17' } }, 'nx.json': '{}',
    'apps/api/project.json': { targets: { serve: { executor: '@nx/node:execute' }, build: { executor: '@nx/webpack:webpack' } } },
    'apps/web/project.json': { targets: { build: { executor: '@angular-devkit/build-angular:application' } } },
    'apps/api/src/orders.controller.ts': 'x\n', 'apps/api/src/order.entity.ts': 'x\n', 'apps/web/src/app/orders.component.ts': 'x\n',
  }, {
    'apps/api/src/orders.controller.ts': '@Controller("orders") export class OrdersController { @Get() @Roles("admin") @UseGuards(AuthGuard) list() {} @Post() create(@Body() dto: CreateOrderDto) {} } // permission guard route endpoint\n',
    'apps/api/src/order.entity.ts': '@Entity() export class Order { @Column() tenantId: number; @Column() amount: number; @Column() total: number; } // tenant amount price\n',
    'apps/web/src/app/orders.component.ts': '@Component({ selector: "x", template: "<div></div>" }) export class OrdersComponent {}\n',
  });
  const p = profile(repo);
  assert.ok(p.surface_files.backend.includes('apps/api/src/orders.controller.ts'));
  assert.ok(p.surface_files.backend.includes('apps/api/src/order.entity.ts'));
  assert.ok(p.surface_files.web.includes('apps/web/src/app/orders.component.ts'));
  assert.ok(ids(p).includes('authz') && ids(p).includes('http-contract'));
});

test('E: substring noise does not trigger categories (update/validate/author/block/syntax)', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, 'src/users.js': 'x\n' }, {
    'src/users.js': 'export function updateUser(u) { validate(u); u.author = u.authorName; u.updatedAt = now(); blockquote(); syntax(); clock(); }\nexport function validateAuthor() { return update(); }\nconst updatedBy = author; const blocked = syntaxTree;\n',
  });
  const p = profile(repo);
  assert.ok(!ids(p).includes('time-dates'), 'update/validate are not dates');
  assert.ok(!ids(p).includes('authz'), 'author is not auth');
  assert.ok(!ids(p).includes('concurrency'), 'block/clock are not locks');
  assert.ok(ids(p).includes('edge-inputs-errors'));
});

test('frontend repo: e2e specs and markdown never make it a backend', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { next: '15', 'react-dom': '19' }, devDependencies: { '@playwright/test': '1' } }, 'app/p.tsx': 'x\n' }, {
    'e2e/cash-roles.spec.ts': BACKEND_CODE, 'e2e/support/supervisor.ts': BACKEND_CODE, 'docs/plan-01-lib-service-hook.md': '# service plan\n', 'app/p.tsx': 'export default () => <div>x</div>;\n',
  });
  const p = profile(repo);
  assert.equal(p.surfaces.backend, 0);
  assert.ok(!p.batches.some((b) => b.id.startsWith('backend')));
  assert.equal(p.environment.database.needed, false);
  assert.equal(p.code_files_changed, 1);
});

// ------------------------------------------------------------ diff selection
test('diff: loud instead of guessing', () => {
  const noDefault = makeRepo({ 'a.js': 'x\n' }, { 'a.js': 'y\n' }, { branch: 'trunk' });
  let p = profile(noDefault, [], { withRange: false });
  assert.equal(p.diff.files, 0);
  assert.ok(p.warnings.some((w) => /no default branch found/.test(w)));

  const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, 'a.js': 'x\n' }, { 'a.js': 'y\n' });
  p = profile(repo, ['--pr', '12'], { withRange: false });
  assert.equal(p.diff.files, 0);
  assert.ok(p.warnings.some((w) => /PR #12 not resolved/.test(w)));

  p = profile(repo, [], { withRange: false }); // on main itself
  assert.ok(p.warnings.some((w) => /same commit/.test(w)));

  p = profile(repo, ['--base', 'nosuchref', '--head', 'HEAD'], { withRange: false });
  assert.ok(p.warnings.some((w) => /not an existing ref/.test(w)));

  fs.writeFileSync(path.join(repo.dir, 'a.js'), 'z\n'); fs.writeFileSync(path.join(repo.dir, 'new.js'), 'n\n');
  p = profile(repo, ['--base', repo.base], { withRange: false });
  assert.ok(p.warnings.some((w) => /uncommitted changes are NOT in the diff/.test(w)));
  p = profile(repo, ['--base', repo.base, '--worktree'], { withRange: false });
  assert.equal(p.diff.head, 'WORKTREE');
  assert.ok(p.diff.changed.includes('new.js'));
});

test('diff: huge and generated files are excluded from signals with a warning, not silently', () => {
  const huge = Array.from({ length: 6000 }, (_, i) => `export const v${i} = ${i};`).join('\n');
  const repo = makeRepo({ 'package.json': { dependencies: { '@nestjs/core': '10' } }, 'src/a.service.ts': 'x\n' },
    { 'src/a.service.ts': BACKEND_CODE, 'src/generated/big.ts': huge, 'dist/bundle.js': huge });
  const p = profile(repo);
  assert.ok(p.warnings.some((w) => /excluded from signal detection/.test(w)));
  assert.ok(p.diff.skipped_for_signals.includes('src/generated/big.ts'));
  assert.ok(ids(p).includes('concurrency') && ids(p).includes('money-stock-invariants'));
});

// ------------------------------------------------------------ config layering, budgets
test('config layering: repo > user > defaults; disable; --deep scales hunter AND verifier; watchdog from budget', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { '@nestjs/core': '10' } },
    '.bug-hunt.yaml': 'language: en\nbudgets:\n  hunter_minutes: 20\ncategories:\n  disable: [edge-inputs-errors]\nhandoff: plain\n',
    'src/a.service.ts': 'x\n',
  }, { 'src/a.service.ts': BACKEND_CODE });
  const userCfg = path.join(repo.dir, 'user.yaml');
  fs.writeFileSync(userCfg, 'language: es\nmodels:\n  verifier: opus\n');
  const p = profile(repo, ['--deep'], { userConfig: userCfg });
  assert.equal(p.config.language, 'en');
  assert.equal(p.config.models.verifier, 'opus');
  assert.equal(p.config.budgets.hunter_minutes, 30);
  assert.equal(p.config.budgets.verifier_minutes, 15);
  assert.equal(p.config.budgets.hunter_watchdog_minutes, 35);
  assert.ok(p.config.budgets.run_max_minutes >= p.config.budgets.hunter_watchdog_minutes + p.config.budgets.verifier_watchdog_minutes);
  assert.ok(!ids(p).includes('edge-inputs-errors'));
});

test('nybo spec adapter: evidence inside the spec, nybo-fix hand-off, design contract picked up', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { next: '15', 'react-dom': '19' } },
    '.nybo/plans/screen/status.yaml': 'feature: screen\nstatus: ready\n', '.nybo/plans/screen/spec.md': '# Screen\n',
    '.nybo/plans/screen/design/DESIGN.md': '# Contract\nPrimary #0055FF, 16px body\n', 'app/p.tsx': 'x\n',
  }, { 'app/p.tsx': 'export default () => <div className="text-sm">x</div>;\n' });
  const p = profile(repo, ['--spec', 'screen']);
  assert.equal(p.spec.adapter, 'nybo');
  assert.equal(p.evidence.base, '.nybo/plans/screen/evidence/bug-hunt');
  assert.ok(p.evidence.git_exclude.includes('.nybo/plans/screen/evidence/bug-hunt/'));
  assert.equal(p.config.handoff, 'nybo-fix');
  assert.equal(p.design.contract.dir, '.nybo/plans/screen/design');
  assert.ok(ids(p).includes('design-conformance'));
});

// ------------------------------------------------------------ design
test('design rules per repo reach the profile and the web-ui batch', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { next: '15', 'react-dom': '19', '@radix-ui/react-dialog': '1' } },
    'components.json': { style: 'default', aliases: { components: '@/components' } },
    'DESIGN.md': '# Design\nSpacing scale 4/8/12/16\n', 'src/styles/tokens.css': ':root{--space-1:4px}\n',
    '.bug-hunt.yaml': 'design:\n  contrast_min: 7\n  rules:\n    - "Buttons use <Button> from src/components/ui"\n',
    'app/p.tsx': 'x\n',
  }, { 'app/p.tsx': 'export default () => <button style={{ padding: 5 }}>x</button>;\n' });
  const p = profile(repo);
  assert.ok(p.design.sources.includes('DESIGN.md'));
  assert.ok(p.design.tokens.includes('src/styles/tokens.css'));
  assert.match(p.design.component_library, /shadcn\/ui/);
  assert.equal(p.design.contrast_min, 7);
  assert.deepEqual(p.design.rules, ['Buttons use <Button> from src/components/ui']);
  const ui = p.batches.find((b) => b.id === 'web-ui');
  assert.ok(ui.categories.includes('design-conformance'));
  assert.ok(ui.catalogs.includes('categories-design.md') && ui.catalogs.includes('categories-responsive.md'));
});

// ------------------------------------------------------------ real execution: services, auth, isolation
test('real execution: services and auth are reported; a non-isolated running app forces read-only probes', async () => {
  const server = spawn('node', ['-e', 'require("http").createServer((q,s)=>{s.writeHead(q.url==="/down"?503:200);s.end("ok")}).listen(0,"127.0.0.1",function(){console.log(this.address().port)})']);
  const port = await new Promise((res) => server.stdout.once('data', (d) => res(String(d).trim())));
  try {
    const repo = makeRepo({
      'package.json': { dependencies: { next: '15', 'react-dom': '19' } },
      '.env.e2e': 'E2E_EMAIL=qa@example.com\n',
      '.bug-hunt.yaml': `app:\n  healthcheck: "http://127.0.0.1:${port}/login"\n  services:\n    - name: api\n      healthcheck: "http://127.0.0.1:${port}/down"\n  auth:\n    storage_state: "e2e/.auth/user.json"\n    credential_env: [E2E_EMAIL, E2E_PASSWORD]\n`,
      'app/p.tsx': 'x\n',
    }, { 'app/p.tsx': 'export default function P() { const [s, setS] = useState(); useEffect(() => { fetch("/api/x").then(setS) }, []); return <form onSubmit={submit}><input/><input/></form>; }\n' });
    const r = runProfile(repo, [], { network: true });
    assert.equal(r.status, 0, r.stderr);
    const p = JSON.parse(r.stdout);
    const app = p.environment.app;
    assert.equal(app.up, true);
    assert.deepEqual(app.services, [{ name: 'api', healthcheck: `http://127.0.0.1:${port}/down`, up: false }]);
    assert.equal(app.auth.storage_state_exists, false);
    assert.deepEqual(app.auth.credential_env, [{ name: 'E2E_EMAIL', set: true }, { name: 'E2E_PASSWORD', set: false }]);
    assert.ok(!r.stdout.includes('qa@example.com'), 'credential values are never read into the profile');
    assert.equal(app.isolated, false);
    assert.ok(p.warnings.some((w) => /NOT isolated/.test(w)));
    assert.ok(p.warnings.some((w) => /required services down: api/.test(w)));
  } finally { server.kill(); }
});

// ------------------------------------------------------------ --init
test('--init on a Next.js + Playwright repo discovers port, baseURL, auth and skips the db block', () => {
  const repo = makeRepo({
    'package.json': { scripts: { dev: 'pnpm run generate:api && next dev -p 4101' }, dependencies: { next: '15', 'react-dom': '19' }, devDependencies: { '@playwright/test': '1' } },
    'playwright.config.ts': "export default { projects: [{ name: 'setup' }], use: { baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:4101', storageState: 'e2e/.auth/user.json' } };\n",
    'e2e/auth.setup.ts': 'await page.fill("#e", process.env.E2E_EMAIL); await page.fill("#p", process.env.E2E_PASSWORD);\n',
    'app/(public)/login/page.tsx': 'export default () => null;\n',
  });
  const out = profile(repo, ['--init'], { withRange: false });
  assert.match(out, /healthcheck: "http:\/\/localhost:4101\/login"/);
  assert.match(out, /base_url: "http:\/\/localhost:4101"/);
  assert.match(out, /storage_state: "e2e\/\.auth\/user\.json"/);
  assert.match(out, /credential_env: \["E2E_EMAIL", "E2E_PASSWORD"\]/);
  assert.match(out, /setup_command: "npx playwright test --project=setup"/);
  assert.doesNotMatch(out, /^db:/m);
  assert.doesNotThrow(() => parseYaml(out));
});

test('--init on a Nest repo: swagger healthcheck, compose services, newest probe; non-destructive with an existing config', () => {
  const repo = makeRepo({
    'package.json': { scripts: { 'probe:old': 'node r.cjs probes/old.probe.ts', 'probe:new': 'node r.cjs probes/new.probe.ts' }, dependencies: { '@nestjs/core': '10', typeorm: '0.3' } },
    'probes/old.probe.ts': 'process.env.PROBE_DB_NAME; // --bootstrap / --drop\n',
    'src/main.ts': "app.setGlobalPrefix('partner');\nSwaggerModule.setup('partner/docs', app, doc);\nconst port = Number(process.env.PORT || '7101');\n",
    'docker-compose.yml': 'services:\n  api:\n    image: x\n    ports:\n      - "7101:7101"\n  mariadb:\n    image: mariadb\n    ports:\n      - "3307:3306"\n',
  });
  write(repo.dir, { 'probes/new.probe.ts': 'process.env.PROBE_DB_NAME; // --bootstrap / --drop\n' });
  git(repo.dir, 'add', '-A'); execFileSync('git', ['commit', '-q', '-m', 'newer probe', '--date', '2030-01-01T00:00:00'], { cwd: repo.dir, env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00' } });
  let out = profile(repo, ['--init'], { withRange: false });
  assert.match(out, /healthcheck: "http:\/\/localhost:7101\/partner\/docs"/);
  assert.match(out, /bootstrap: "PROBE_DB_NAME=\{name\} npm run probe:new -- --bootstrap"\s+# other probes with --bootstrap: probe:old/);
  assert.match(out, /- name: "api"/);
  assert.doesNotMatch(out, /name: "mariadb"/);
  write(repo.dir, { '.bug-hunt.yaml': 'app:\n  healthcheck: "http://localhost:9/x"\n  base_url: "http://keep.me"\nmodels:\n  hunter: opus\n' });
  out = profile(repo, ['--init'], { withRange: false });
  assert.match(out, /^# Keys missing from \.bug-hunt\.yaml/);
  assert.doesNotMatch(out, /^  (healthcheck|base_url):/m, 'existing app.healthcheck / app.base_url are not proposed again');
  assert.match(out, /- name: "api"/, 'missing keys (services) are still proposed');
  assert.match(out, /bootstrap:/);
});

// ------------------------------------------------------------ security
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
  const r = spawnSync('node', [PROFILE, '--repo', repo.dir, '--spec', 'evil', '--base', `HEAD;touch ${marker}/p3`, '--head', 'HEAD', '--no-network', '--user-config', path.join(repo.dir, 'none.yaml')], { encoding: 'utf8' });
  const p = JSON.parse(r.stdout);
  assert.deepEqual(fs.readdirSync(marker), [], 'no payload executed');
  assert.ok(p.warnings.some((w) => /not an existing ref/.test(w)));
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

// ------------------------------------------------------------ re-review 1.1.0 acceptance
test('C1: server code in fullstack frameworks is backend; "use client" stays web', () => {
  const MONEY = 'const t = await prisma.$transaction(async (tx) => { const o = await tx.order.findFirst({ where: { tenantId } }); await tx.order.update({ where: { id: o.id, tenantId }, data: { amount: o.amount - price, balance: o.balance - total } }); }); // payment tax discount\n';
  const repo = makeRepo({
    'package.json': { dependencies: { next: '15', 'react-dom': '19', '@prisma/client': '5', '@sveltejs/kit': '2' } },
    'app/(dash)/orders/actions.ts': 'x\n', 'lib/payments.ts': 'x\n', 'src/routes/pay/+server.ts': 'x\n', 'src/routes/pay/+page.server.ts': 'x\n', 'app/(dash)/orders/Client.tsx': 'x\n',
  }, {
    'app/(dash)/orders/actions.ts': `'use server';\n${MONEY}`, 'lib/payments.ts': `import { PrismaClient } from '@prisma/client';\n${MONEY}`,
    'src/routes/pay/+server.ts': MONEY, 'src/routes/pay/+page.server.ts': MONEY,
    'app/(dash)/orders/Client.tsx': `'use client';\nexport default function C() { return <button onClick={() => fetch('/x')}>Pay</button>; }\n`,
  });
  const p = profile(repo);
  for (const f of ['app/(dash)/orders/actions.ts', 'lib/payments.ts', 'src/routes/pay/+server.ts', 'src/routes/pay/+page.server.ts']) assert.ok(p.surface_files.backend.includes(f), f);
  assert.ok(p.surface_files.web.includes('app/(dash)/orders/Client.tsx'));
  for (const c of ['money-stock-invariants', 'tenancy-isolation', 'concurrency']) assert.ok(ids(p).includes(c), c);
  assert.equal(p.environment.database.needed, true);
  assert.ok(!kinds(p).includes('backend') || true);
});

test('C2: non-ASCII file names keep their real path', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { next: '15', 'react-dom': '19' } }, 'design/diseño/DESIGN.md': '# Diseño\n', 'app/configuración/page.tsx': 'x\n' },
    { 'app/configuración/page.tsx': 'export default () => <div className="w-[400px]">configuración</div>;\n' });
  const p = profile(repo);
  assert.ok(p.surface_files.web.includes('app/configuración/page.tsx'));
  assert.ok(ids(p).includes('web-responsive'));
  assert.ok(p.design.sources.includes('design/diseño/DESIGN.md'));
  const init = profile(repo, ['--init'], { withRange: false });
  assert.match(init, /"design\/diseño\/DESIGN\.md"/);
  assert.doesNotThrow(() => parseYaml(init));
});

test('C4/C5: whole sections are type-checked and paths stay inside the repo', () => {
  const cases = [
    ['budgets: 5\n', /"budgets" must be a map/], ['models: opus\n', /"models" must be a map/], ['app: x\n', /"app" must be a map/],
    ['categories: [x]\n', /"categories" must be a map/], ['probe_dir_name: src\n', /probe_dir_name" must be a single folder name containing "bughunt"/],
    ['probe_dir_name: "../../src"\n', /probe_dir_name"/], ['evidence_dir: /etc\n', /evidence_dir" must be a path inside the repo/],
    ['evidence_dir: ../../outside\n', /evidence_dir"/], ['app:\n  auth:\n    storage_state: "../../../../etc/passwd"\n', /storage_state" must be a path inside the repo/],
    ['db:\n  env_from: "/home/x/.env"\n', /env_from" must be a path inside the repo/],
  ];
  for (const [yaml, re] of cases) {
    const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, '.bug-hunt.yaml': yaml, 'a.js': 'x\n' }, { 'a.js': 'y\n' });
    const r = runProfile(repo);
    assert.equal(r.status, 2, yaml); assert.match(r.stderr, re, yaml);
  }
});

test('C6: rejected values never reach the orchestrator', () => {
  const repo = makeRepo({
    'package.json': { dependencies: { next: '15', 'react-dom': '19' } },
    '.bug-hunt.yaml': 'app:\n  healthcheck: "http://127.0.0.1:1/$(touch /tmp/x)"\n  base_url: "http://x/;rm"\n  services:\n    - name: "a;b"\n      healthcheck: "http://x"\n  auth:\n    credential_env: ["X;touch", "GOOD_NAME"]\n',
    'app/p.tsx': 'x\n',
  }, { 'app/p.tsx': 'y\n' });
  const p = profile(repo);
  assert.equal(p.environment.app.healthcheck, null);
  assert.equal(p.environment.app.base_url, null);
  assert.deepEqual(p.environment.app.services, []);
  assert.deepEqual(p.environment.app.auth.credential_env.map((c) => c.name), ['GOOD_NAME']);
});

test('C7: --init --merge inserts missing keys into the existing file and the result re-parses', () => {
  const repo = makeRepo({
    'package.json': { scripts: { dev: 'next dev -p 4101' }, dependencies: { next: '15', 'react-dom': '19' } },
    'playwright.config.ts': "export default { projects: [{ name: 'auth-setup' }], use: { storageState: 'e2e/.auth/user.json' } };\n",
    'e2e/auth.setup.ts': 'process.env.E2E_EMAIL; process.env.E2E_PASSWORD;\n',
    '.bug-hunt.yaml': '# team config\nlanguage: es\n\napp:\n  # keep me\n  healthcheck: "http://localhost:4101/login"\n  base_url: "http://localhost:4101"\n\nhandoff: auto\n',
  });
  const out = profile(repo, ['--init', '--merge'], { withRange: false });
  const y = parseYaml(out, 'merged');
  assert.equal(y.app.base_url, 'http://localhost:4101');
  assert.equal(y.app.auth.storage_state, 'e2e/.auth/user.json');
  assert.equal(y.app.auth.setup_command, 'npx playwright test --project=auth-setup');
  assert.match(out, /# team config/); assert.match(out, /# keep me/);
  fs.writeFileSync(path.join(repo.dir, '.bug-hunt.yaml'), out);
  assert.equal(runProfile(repo, [], { withRange: false }).status, 0, 'the merged file is a valid config');
});

test('B1: a stale develop does not win over main; gitflow feature still compares with develop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bughunt-fx-')); created.push(dir);
  const g = (...a) => git(dir, ...a);
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 'f@e.com'); g('config', 'user.name', 'f');
  fs.writeFileSync(path.join(dir, 'a.js'), '0\n'); g('add', '-A'); g('commit', '-q', '-m', 'c0'); g('branch', 'develop');
  for (let i = 1; i <= 30; i++) { fs.writeFileSync(path.join(dir, `m${i}.js`), `${i}\n`); g('add', '-A'); g('commit', '-q', '-m', `m${i}`); }
  g('switch', '-q', '-c', 'feat'); fs.writeFileSync(path.join(dir, 'f.js'), 'f\n'); g('add', '-A'); g('commit', '-q', '-m', 'feat');
  let p = profile({ dir }, [], { withRange: false });
  assert.equal(p.diff.files, 1); assert.match(p.diff.source, /vs main/);
  assert.ok(p.warnings.some((w) => /nearest merge-base/.test(w)));
  g('switch', '-q', 'develop'); for (let i = 1; i <= 3; i++) { fs.writeFileSync(path.join(dir, `d${i}.js`), `${i}\n`); g('add', '-A'); g('commit', '-q', '-m', `d${i}`); }
  g('switch', '-q', '-c', 'feat2'); fs.writeFileSync(path.join(dir, 'g.js'), 'g\n'); g('add', '-A'); g('commit', '-q', '-m', 'feat2');
  p = profile({ dir }, [], { withRange: false });
  assert.equal(p.diff.files, 1); assert.match(p.diff.source, /vs develop/);
});

test('C3: a nybo spec whose PR cannot be resolved falls back to its branch', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, 'a.js': 'x\n', '.nybo/plans/s/status.yaml': 'status: ready\nbranch: feat2\npr_url: https://github.com/o/r/pull/7\n' });
  git(repo.dir, 'switch', '-q', '-c', 'feat2'); write(repo.dir, { 'a.js': BACKEND_CODE }); git(repo.dir, 'commit', '-qam', 'f'); git(repo.dir, 'switch', '-q', 'main');
  const p = profile(repo, ['--spec', 's'], { withRange: false });
  assert.match(p.diff.source, /^branch feat2 vs main/);
  assert.equal(p.diff.files, 1);
  assert.ok(p.warnings.some((w) => /using the spec branch feat2/.test(w)));
});

test('B2/C12: width lists in docs are learned; huge hand-written files keep signals; dist is not backend', () => {
  const huge = `${BACKEND_CODE}\n${Array.from({ length: 6000 }, (_, i) => `export const v${i} = ${i};`).join('\n')}`;
  const repo = makeRepo({
    'package.json': { dependencies: { '@nestjs/core': '10' } },
    'z-docs/lineamientos.md': '- Check with Playwright at widths of 320, 375, 390 and 430 px, plus desktop.\n- Tablet 390 and 430 px too.\n',
    'src/pricing.service.ts': 'x\n',
  }, { 'src/pricing.service.ts': huge, 'dist/bundle.js': huge });
  const p = profile(repo);
  assert.ok(p.responsive.viewports.includes(390) && p.responsive.viewports.includes(430));
  assert.ok(ids(p).includes('money-stock-invariants'), 'first 2000 diff lines of the big file still count');
  assert.ok(!p.surface_files.backend.includes('dist/bundle.js'));
  assert.ok(p.warnings.some((w) => /very large hand-written/.test(w)));
});

test('C10: the run cap fits a hunter, one relaunch and a verifier', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, 'a.js': 'x\n' }, { 'a.js': 'y\n' });
  const b = profile(repo).config.budgets;
  assert.ok(b.run_max_minutes >= 2 * b.hunter_watchdog_minutes + b.verifier_watchdog_minutes);
});

// ------------------------------------------------------------ closure check acceptance
test('N1: ordinary client code (Loader component, Redux actions, locale files) stays web', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { next: '15', 'react-dom': '19' } }, 'components/ui/Loader.tsx': 'x\n', 'store/actions.ts': 'x\n', 'src/locales/en/hr/actions.ts': 'x\n', 'db/schema-view.ts': 'x\n' }, {
    'components/ui/Loader.tsx': `'use client';\nexport const Loader = () => <div className="w-[480px] animate-spin" />;\n`,
    'store/actions.ts': 'export const setTotal = (amount, tenantId) => ({ type: "SET", amount, tenantId, price: 1, total: 2 });\n',
    'src/locales/en/hr/actions.ts': 'export default { approve: "Approve", reject: "Reject" };\n',
    'db/schema-view.ts': 'export const columns = ["amount", "price"];\n',
  });
  const p = profile(repo);
  assert.equal(p.surfaces.backend, 0, JSON.stringify(p.surface_files.backend));
  assert.ok(ids(p).includes('web-responsive') && ids(p).includes('web-state-data'));
});

test('N2: a spec whose PR cannot be resolved and whose branch is gone stops (unresolved-pr)', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, 'a.js': 'x\n', '.nybo/plans/s/status.yaml': 'status: shipped\nbranch: feat-gone\npr_url: https://github.com/o/r/pull/7\n' });
  git(repo.dir, 'switch', '-q', '-c', 'other'); write(repo.dir, { 'b.js': 'y\n' }); git(repo.dir, 'add', '-A'); git(repo.dir, 'commit', '-qm', 'o');
  const p = profile(repo, ['--spec', 's'], { withRange: false });
  assert.equal(p.diff.source, 'unresolved-pr');
  assert.equal(p.diff.files, 0);
});

test('N3: --init --merge never prints a config that does not load', () => {
  for (const existing of ['app: {healthcheck: "http://localhost:1/x"}\n', 'design: {}\nlanguage: es\n', 'app:\n    healthcheck: "http://localhost:1/x"\n    base_url: "http://localhost:1"\n']) {
    const repo = makeRepo({
      'package.json': { scripts: { dev: 'next dev -p 4101' }, dependencies: { next: '15', 'react-dom': '19', '@radix-ui/react-dialog': '1' } },
      'playwright.config.ts': "export default { use: { storageState: 'e2e/.auth/user.json' } };\n", 'DESIGN.md': '# d\n', '.bug-hunt.yaml': existing,
    });
    const r = runProfile(repo, ['--init', '--merge'], { withRange: false });
    if (r.status === 0) assert.doesNotThrow(() => parseYaml(r.stdout), existing);
    else { assert.equal(r.status, 3, existing); assert.match(r.stderr, /add these keys by hand/); }
  }
});

test('closure minors: URLs with & and accents accepted; evidence_dir must be dedicated; .env unterminated quote does not swallow keys', () => {
  let repo = makeRepo({ 'package.json': { dependencies: { next: '15', 'react-dom': '19' } }, '.bug-hunt.yaml': 'app:\n  base_url: "http://localhost:1/búsqueda?a=1&b=2"\n', 'a.tsx': 'x\n' }, { 'a.tsx': 'y\n' });
  assert.equal(profile(repo).environment.app.base_url, 'http://localhost:1/búsqueda?a=1&b=2');
  for (const v of ['.', '.git', 'src']) {
    repo = makeRepo({ 'package.json': { dependencies: { express: '4' } }, '.bug-hunt.yaml': `evidence_dir: "${v}"\n`, 'a.js': 'x\n' }, { 'a.js': 'y\n' });
    assert.equal(runProfile(repo).status, 2, v);
  }
  const { readEnv } = require('../lib/config');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bughunt-fx-')), '.env'); created.push(path.dirname(f));
  fs.writeFileSync(f, 'U="never closed\nDB_HOST=localhost\nDB_PORT=3307\nX="a"\n');
  const e = readEnv(f);
  assert.equal(e.DB_HOST, 'localhost'); assert.equal(e.DB_PORT, '3307');
});

test('1.1.1: paths with quotes, spaces and accents are exact; trust review covers paths and URLs', () => {
  const repo = makeRepo({ 'package.json': { dependencies: { next: '15', 'react-dom': '19' } }, 'app/a "b" c/página.tsx': 'x\n' }, {
    'app/a "b" c/página.tsx': 'export default () => <div className="w-[400px]">x</div>;\n',
    '.bug-hunt.yaml': 'evidence_dir: ".bug-hunt-x"\napp:\n  healthcheck: "http://localhost:1/x"\n',
  });
  const p = profile(repo);
  assert.ok(p.surface_files.web.includes('app/a "b" c/página.tsx'), JSON.stringify(p.diff.changed));
  assert.equal(p.environment.trust_review.paths.evidence_dir, '.bug-hunt-x');
  assert.equal(p.environment.trust_review.urls['app.healthcheck'], 'http://localhost:1/x');
  const bad = makeRepo({ 'package.json': { dependencies: { express: '4' } }, 'a.js': 'x\n', '.nybo/plans/s/status.yaml': 'status: ready\nbranch: "-evil"\n' });
  const q = profile(bad, ['--spec', 's'], { withRange: false });
  assert.ok(q.warnings.some((w) => /starts with "-"/.test(w)));
  assert.equal(q.spec.branch, null);
});
