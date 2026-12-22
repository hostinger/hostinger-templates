import assert from 'node:assert/strict';
import { test } from 'node:test';
import { npmLockVersions } from './upstream-advisories.mjs';
import { onlyDependencyVersionsDiffer, onlyWorkspaceOverridesDiffer } from './upstream-copy.mjs';
import { planOverrides } from './upstream-overrides.mjs';

const WORKSPACE = 'allowBuilds:\n  esbuild: true\n';
const pnpmLock = (...packages) => `lockfileVersion: '9.0'\n\npackages:\n\n${packages.map((name) => `  '${name}':\n    resolution: {integrity: sha512-x}\n`).join('\n')}`;
const pnpm = (workspace, ...packages) => ({ 'package.json': '{}\n', 'pnpm-workspace.yaml': workspace, 'pnpm-lock.yaml': pnpmLock(...packages) });

const npmLock = (packages) =>
  JSON.stringify({ packages: Object.fromEntries([['', {}], ...Object.entries(packages).map(([path, version]) => [`node_modules/${path}`, { version }])]) });
const npm = (manifest, packages = {}) => ({ 'package.json': `${JSON.stringify(manifest, null, 2)}\n`, 'package-lock.json': npmLock(packages) });

test('an override upstream still needs is kept next to upstream settings', () => {
  const next = pnpm(`${WORKSPACE}  sharp: true\n`, 'css-what@7.0.0');
  const plan = planOverrides({
    pinned: pnpm(WORKSPACE),
    copy: pnpm(`${WORKSPACE}overrides:\n  css-what@<8.1.0: ^8.1.0\n`),
    next,
  });
  assert.deepEqual(plan.files, { 'pnpm-workspace.yaml': "allowBuilds:\n  esbuild: true\n  sharp: true\noverrides:\n  'css-what@<8.1.0': '^8.1.0'\n" });
  assert.deepEqual(plan.kept, ['css-what@<8.1.0: ^8.1.0']);
  assert.deepEqual(plan.dropped, []);
  assert.ok(onlyWorkspaceOverridesDiffer(next['pnpm-workspace.yaml'], plan.files['pnpm-workspace.yaml']));
});

test('an override upstream caught up with is dropped, so it cannot hold upstream back', () => {
  const plan = planOverrides({
    pinned: pnpm(WORKSPACE),
    copy: pnpm(`${WORKSPACE}overrides:\n  sharp: ^0.35.6\n  fflate@<0.7.5: ^0.7.5\n  gone: ^1.0.0\n`),
    next: pnpm(WORKSPACE, 'sharp@0.36.0', 'fflate@0.7.4', 'fflate@0.8.3'),
  });
  assert.deepEqual(plan.kept, ['fflate@<0.7.5: ^0.7.5']);
  assert.deepEqual(plan.dropped, ['sharp: ^0.35.6', 'gone: ^1.0.0']);
});

test('an override for every copy is narrowed when upstream also resolves a safe one', () => {
  const plan = planOverrides({
    pinned: pnpm(WORKSPACE),
    copy: pnpm(`${WORKSPACE}overrides:\n  postcss-selector-parser: ^6.1.6\n  '@scope/old': ^2.0.0\n`),
    next: pnpm(WORKSPACE, 'postcss-selector-parser@6.0.10', 'postcss-selector-parser@7.1.0', '@scope/old@1.0.0'),
  });
  assert.deepEqual(plan.kept, ['postcss-selector-parser@<6.1.6: ^6.1.6', '@scope/old: ^2.0.0']);
  assert.match(plan.files['pnpm-workspace.yaml'], /'postcss-selector-parser@<6\.1\.6': '\^6\.1\.6'/);
});

test('nothing is written when upstream needs none of our overrides', () => {
  const plan = planOverrides({
    pinned: pnpm(WORKSPACE),
    copy: pnpm(`${WORKSPACE}overrides:\n  css-what: ^8.1.0\n`),
    next: pnpm(WORKSPACE, 'css-what@8.1.0'),
  });
  assert.deepEqual(plan.files, {});
  assert.deepEqual(plan.dropped, ['css-what: ^8.1.0']);
});

test('upstream overrides stay upstream: only the ones we added or changed are carried over', () => {
  const upstream = `${WORKSPACE}overrides:\n  vite: 8.3.5\n  undici: 8.12.2\n`;
  assert.equal(planOverrides({ pinned: pnpm(upstream), copy: pnpm(upstream), next: pnpm(WORKSPACE) }), null);

  const plan = planOverrides({
    pinned: pnpm(upstream),
    copy: pnpm(`${WORKSPACE}overrides:\n  vite: 8.3.8\n  undici: 8.12.2\n`),
    next: pnpm(`${WORKSPACE}overrides:\n  vite: 8.3.6\n  undici: 8.12.3\n`, 'vite@8.3.6', 'undici@8.12.3'),
  });
  assert.equal(plan.files['pnpm-workspace.yaml'], `${WORKSPACE}overrides:\n  undici: 8.12.3\n  'vite': '8.3.8'\n`);
});

test('selectors name the overridden package: scopes, ranges and pnpm parents', () => {
  const plan = planOverrides({
    pinned: pnpm(WORKSPACE),
    copy: pnpm(
      `${WORKSPACE}overrides:\n  '@astrojs/markdown-remark@<7.3.0': ^7.4.0\n  'brace-expansion@>=4.0.0 <5.0.12': ^5.0.12\n  'svgo@4>css-what': ^8.1.0\n  'css-select>nth-check': ^2.1.1\n`,
    ),
    next: pnpm(WORKSPACE, '@astrojs/markdown-remark@7.2.0', 'brace-expansion@5.0.1', 'css-what@7.0.0', 'nth-check@2.1.1'),
  });
  assert.equal(plan.kept.length, 3);
  assert.deepEqual(plan.dropped, ['css-select>nth-check: ^2.1.1']);
});

test('an override without one clear minimum is kept', () => {
  const plan = planOverrides({
    pinned: pnpm(WORKSPACE),
    copy: pnpm(`${WORKSPACE}overrides:\n  a: ^1.2.0 || ^2.0.0\n  b: <3\n  c: $c\n`),
    next: pnpm(WORKSPACE, 'a@9.0.0', 'b@9.0.0', 'c@9.0.0'),
  });
  assert.equal(plan.kept.length, 3);
});

test('npm overrides are carried in package.json, nested ones as a whole', () => {
  const next = npm({ name: 'app', dependencies: { astro: '^8.0.0' }, overrides: { yaml: '>=2.8.3' } }, { 'css-what': '8.1.0', sharp: '0.35.4', svgo: '4.0.1' });
  const plan = planOverrides({
    pinned: npm({ name: 'app', overrides: { yaml: '>=2.8.3' } }),
    copy: npm({ name: 'app', overrides: { yaml: '>=2.8.3', 'astro-compress': { sharp: '^0.35.3', svgo: '^4.1.0' }, 'css-what': '^8.1.0' } }),
    next,
  });
  const written = JSON.parse(plan.files['package.json']);
  assert.deepEqual(written.overrides, { yaml: '>=2.8.3', 'astro-compress': { sharp: '^0.35.3', svgo: '^4.1.0' } });
  assert.deepEqual(plan.dropped, ['css-what: ^8.1.0']);
  assert.ok(onlyDependencyVersionsDiffer(JSON.parse(next['package.json']), written));
});

test('a direct npm range that allows versions below its kept override is raised, never lowered', () => {
  const next = npm(
    { dependencies: { vite: '^7.0.0', sharp: '^0.36.0', svgo: '^4.0.0', yaml: '>=1', katex: 'npm:other@^0.18.0' }, devDependencies: { undici: '8.1.0' } },
    {
      vite: '7.3.0',
      sharp: '0.36.0',
      'old/node_modules/sharp': '0.34.5',
      svgo: '4.2.0',
      'old/node_modules/svgo': '4.0.1',
      yaml: '2.9.0',
      'old/node_modules/yaml': '1.10.0',
      katex: '0.18.0',
      undici: '8.1.0',
    },
  );
  const plan = planOverrides({
    pinned: npm({}),
    copy: npm({ overrides: { vite: '^8.0.0', sharp: '^0.35.6', svgo: '^4.1.0', yaml: '^1.10.3', katex: '^0.19.1', 'undici@<8.12.2': '^8.12.2' } }),
    next,
  });
  const written = JSON.parse(plan.files['package.json']);
  assert.deepEqual(written, {
    dependencies: { vite: '^8.0.0', sharp: '^0.36.0', svgo: '^4.2.0', yaml: '^2.9.0', katex: 'npm:other@^0.18.0' },
    devDependencies: { undici: '^8.12.2' },
    overrides: {
      vite: '^8.0.0',
      'sharp@<0.35.6': '^0.35.6',
      'svgo@<4.1.0': '^4.1.0',
      'yaml@<1.10.3': '^1.10.3',
      katex: '^0.19.1',
      'undici@<8.12.2': '^8.12.2',
    },
  });
  assert.ok(onlyDependencyVersionsDiffer(JSON.parse(next['package.json']), written));
});

test('locked npm copies below a kept override are dropped, so npm resolves them again', () => {
  const plan = planOverrides({
    pinned: npm({}),
    copy: npm({ overrides: { sharp: '^0.35.6', typography: { '.': '^0.5.20', 'css-what': '^8.1.0' } } }),
    next: npm({}, { sharp: '0.35.7', 'old/node_modules/sharp': '0.34.5', 'old/node_modules/sharp/node_modules/color': '1.0.0', typography: '0.5.19', 'typography/node_modules/css-what': '7.0.0', '@scope/sharp': '0.1.0' }),
  });
  assert.deepEqual(npmLockVersions(plan.files['package-lock.json']), new Map([['sharp', new Set(['0.35.7'])], ['@scope/sharp', new Set(['0.1.0'])]]));
});

test('package.json keeps upstream indentation', () => {
  const plan = planOverrides({
    pinned: npm({}),
    copy: npm({ overrides: { 'css-what': '^8.1.0' } }),
    next: { ...npm({}, { 'css-what': '7.0.0' }), 'package.json': '{\n\t"name": "app"\n}\n' },
  });
  assert.equal(plan.files['package.json'], '{\n\t"name": "app",\n\t"overrides": {\n\t\t"css-what": "^8.1.0"\n\t}\n}\n');
});

test('a copy whose upstream changed package manager needs a person', () => {
  const copy = pnpm(`${WORKSPACE}overrides:\n  css-what: ^8.1.0\n`);
  assert.throws(() => planOverrides({ pinned: pnpm(WORKSPACE), copy, next: npm({}, { 'css-what': '7.0.0' }) }), /css-what: \^8\.1\.0.*import it by hand/);
  assert.equal(planOverrides({ pinned: pnpm(WORKSPACE), copy: pnpm(WORKSPACE), next: npm({}) }), null);
});
