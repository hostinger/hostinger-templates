import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import {
  auditPolicy,
  bunBuildSteps,
  buildsWithBun,
  catalogEntry,
  commandEnv,
  corepackShimsDir,
  installArgs,
  packageManager,
  packageManagerCommand,
  previewArgs,
  previewPlan,
  staticOutputDir,
} from './template-commands.mjs';

const root = mkdtempSync(join(tmpdir(), 'template-commands-'));
after(() => rmSync(root, { recursive: true, force: true }));

const VENDORED = { id: 'app', source: { repository: 'owner/app' }, deploy: {} };
const OURS = { id: 'app', deploy: {} };

function template(name, files = {}) {
  const dir = join(root, name, 'app');
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

test('the catalog entry is found by the folder name', () => {
  const catalog = join(root, 'templates.json');
  writeFileSync(catalog, JSON.stringify({ templates: [VENDORED] }));
  assert.deepEqual(catalogEntry(template('catalog'), catalog), VENDORED);
  assert.equal(catalogEntry(join(root, 'other'), catalog), null);
});

test('our templates always use npm; vendored ones follow their lockfile', () => {
  const pnpm = template('pnpm', { 'pnpm-lock.yaml': '' });
  assert.equal(packageManager(pnpm, OURS), 'npm');
  assert.equal(packageManager(pnpm, VENDORED), 'pnpm');
  assert.throws(() => packageManager(template('yarn', { 'yarn.lock': '' }), VENDORED), /no package-lock.json/);
  assert.equal(packageManager(template('npm', { 'package-lock.json': '{}', 'yarn.lock': '' }), VENDORED), 'npm');
  assert.throws(() => packageManager(template('none'), VENDORED), /no package-lock.json/);
});

test('a template builds with Bun only when its deploy block says so', () => {
  assert.equal(buildsWithBun({ id: 'app', deploy: { packageManager: 'bun' } }), true);
  assert.equal(buildsWithBun({ id: 'app', deploy: { packageManager: 'npm' } }), false);
  assert.equal(buildsWithBun({ id: 'app', deploy: {} }), false);
  assert.equal(buildsWithBun(null), false);
});

test('the Bun check installs and builds the way the servers do', () => {
  assert.deepEqual(bunBuildSteps(), [
    ['bun', ['install', '--save-text-lockfile']],
    ['bun', ['run', 'build']],
  ]);
});

test('pnpm runs through corepack with a frozen lockfile', () => {
  assert.deepEqual(packageManagerCommand('npm', installArgs('npm')), ['npm', ['ci']]);
  assert.deepEqual(packageManagerCommand('pnpm', installArgs('pnpm')), ['corepack', ['pnpm', 'install', '--frozen-lockfile']]);
});

test('package scripts reach pnpm through Corepack the way Hostinger runs them', () => {
  const nodePath = join('/opt', 'node', 'bin', 'node');
  const env = commandEnv({ PORT: '4173' }, { env: { PATH: '/usr/bin', HOME: '/home/runner' }, nodePath });
  assert.deepEqual(env.PATH.split(delimiter), [join('/opt', 'node', 'bin'), join('/opt', 'node', 'lib', 'node_modules', 'corepack', 'shims'), '/usr/bin']);
  assert.equal(env.COREPACK_DEFAULT_TO_LATEST, '0');
  assert.equal(env.COREPACK_ENABLE_DOWNLOAD_PROMPT, '0');
  assert.equal(env.HOME, '/home/runner');
  assert.equal(env.PORT, '4173');
});

test('the shims directory is the one the running node ships', { skip: !existsSync(corepackShimsDir()) && 'this node has no Corepack' }, () => {
  assert.ok(existsSync(join(corepackShimsDir(), 'pnpm')));
});

test('static output is the configured directory or a fallback with index.html', () => {
  const dir = template('static', { 'build/index.html': '<html>', 'site/index.html': '<html>' });
  assert.equal(staticOutputDir(dir, {}), join(dir, 'build'));
  assert.equal(staticOutputDir(dir, { outputDirectory: 'site' }), join(dir, 'site'));
  assert.equal(staticOutputDir(dir, { entryFile: 'server.js' }), null);
  assert.equal(staticOutputDir(template('server'), {}), null);
});

test('preview flags go after "--" for npm only', () => {
  assert.deepEqual(previewArgs('astro preview', 4173), ['--', '--host', '127.0.0.1', '--port', '4173']);
  assert.deepEqual(previewArgs('astro preview', 4173, 'pnpm'), ['--host', '127.0.0.1', '--port', '4173']);
  assert.deepEqual(previewArgs('next start', 4173), []);
});

test('a preview script wins for every template', () => {
  const plan = previewPlan({ templateDir: template('preview'), pkg: { scripts: { preview: 'vite preview' } }, entry: VENDORED, pm: 'pnpm', port: 4173 });
  assert.equal(plan.command, 'corepack');
  assert.deepEqual(plan.args, ['pnpm', 'run', 'preview', '--host', '127.0.0.1', '--port', '4173']);
});

test('our templates still need a preview script', () => {
  const plan = previewPlan({ templateDir: template('ours', { 'dist/index.html': '' }), pkg: { scripts: {} }, entry: OURS, pm: 'npm', port: 4173 });
  assert.match(plan.error, /missing a preview script/);
});

test('vendored static output is served as files', () => {
  const dir = template('vendored-static', { 'build/index.html': '' });
  const plan = previewPlan({ templateDir: dir, pkg: { scripts: { start: 'vite' } }, entry: VENDORED, pm: 'npm', port: 4173 });
  assert.equal(plan.command, 'npx');
  assert.deepEqual(plan.args, ['--yes', 'serve@14', '-s', join(dir, 'build'), '-l', 'tcp://127.0.0.1:4173']);
});

test('a vendored Next.js app runs its start script', () => {
  const pkg = { scripts: { start: 'next start' }, dependencies: { next: '16.0.0' } };
  const plan = previewPlan({ templateDir: template('next'), pkg, entry: VENDORED, pm: 'npm', port: 4173 });
  assert.deepEqual([plan.command, plan.args], ['npm', ['run', 'start']]);
  const other = previewPlan({ templateDir: template('next'), pkg: { scripts: { start: 'node server.js' } }, entry: VENDORED, pm: 'npm', port: 4173 });
  assert.match(other.error, /not a Next.js app/);
});

test('audit policy depends on whether a vendored template deploys static files', () => {
  assert.equal(auditPolicy(template('policy-ours', { 'dist/index.html': '' }), OURS), 'regression');
  assert.equal(auditPolicy(template('policy-static', { 'dist/index.html': '' }), VENDORED), 'static-warn');
  assert.equal(auditPolicy(template('policy-server'), VENDORED), 'server-strict');
});
