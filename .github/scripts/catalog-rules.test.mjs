import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { bunWithoutPackageLock, templatesWithBunLock } from './catalog-rules.mjs';

const root = mkdtempSync(join(tmpdir(), 'catalog-rules-'));
after(() => rmSync(root, { recursive: true, force: true }));

function template(id, lockfile) {
  mkdirSync(join(root, 'templates', id), { recursive: true });
  if (lockfile) {
    writeFileSync(join(root, 'templates', id, lockfile), '');
  }
}

test('only a template with a package-lock.json may name bun', () => {
  template('npm-app', 'package-lock.json');
  template('pnpm-app', 'pnpm-lock.yaml');
  template('plain-pnpm', 'pnpm-lock.yaml');
  const catalog = {
    templates: [
      { id: 'npm-app', deploy: { packageManager: 'bun' } },
      { id: 'pnpm-app', deploy: { packageManager: 'bun', outputDirectory: 'dist' } },
      { id: 'plain-pnpm' },
    ],
  };
  assert.deepEqual(bunWithoutPackageLock(catalog, root), ['pnpm-app']);
});

test('npm as the named package manager needs no check', () => {
  template('npm-named', 'pnpm-lock.yaml');
  assert.deepEqual(bunWithoutPackageLock({ templates: [{ id: 'npm-named', deploy: { packageManager: 'npm' } }] }, root), []);
});

test('a committed bun.lock is found, whatever else the template ships', () => {
  template('with-bun-lock', 'bun.lock');
  assert.deepEqual(templatesWithBunLock(root), ['with-bun-lock']);
  assert.deepEqual(templatesWithBunLock(join(root, 'nowhere')), []);
});
