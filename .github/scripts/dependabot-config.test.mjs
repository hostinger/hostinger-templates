import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderDependabotConfig, templateDirectories } from './dependabot-config.mjs';

test('every template is listed in the one npm entry', () => {
  const text = renderDependabotConfig(['astrowind', 'callout']);
  assert.equal(text.match(/package-ecosystem: npm/g).length, 1);
  assert.match(text, /directories:\n\s+- "\/templates\/astrowind"\n\s+- "\/templates\/callout"\n/);
});

test('security updates open one PR per vulnerable package', () => {
  assert.match(renderDependabotConfig(['callout']), /applies-to: security-updates\n\s+group-by: dependency-name\n/);
});

test('version updates are on, capped at 5 open PRs and wait 3 days after a release', () => {
  const text = renderDependabotConfig(['callout']);
  assert.match(text, /\n\s+open-pull-requests-limit: 5\n/);
  assert.match(text, /\n\s+cooldown:\n\s+default-days: 3\n/);
});

test('version updates open one minor/patch PR per outdated package, apart from the security group', () => {
  const text = renderDependabotConfig(['callout']);
  assert.match(text, /applies-to: version-updates\n\s+group-by: dependency-name\n\s+patterns:\n\s+- "\*"\n\s+update-types:\n\s+- minor\n\s+- patch\n/);
  assert.equal(text.match(/applies-to: security-updates/g).length, 1);
  assert.equal(text.match(/applies-to: version-updates/g).length, 1);
});

test('the only ignore rule skips major version updates', () => {
  const text = renderDependabotConfig(['callout']);
  assert.equal(text.match(/\bignore:/g).length, 1);
  assert.match(text, /ignore:\n\s+- dependency-name: "\*"\n\s+update-types:\n\s+- version-update:semver-major\n\s+groups:/);
});

test('template directories are the folders with a package.json, sorted', () => {
  const root = mkdtempSync(join(tmpdir(), 'dependabot-config-'));
  try {
    for (const [id, hasPackage] of [['drop', true], ['astrowind', true], ['notes', false]]) {
      mkdirSync(join(root, 'templates', id), { recursive: true });
      if (hasPackage) {
        writeFileSync(join(root, 'templates', id, 'package.json'), '{}\n');
      }
    }
    assert.deepEqual(templateDirectories(root), ['astrowind', 'drop']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
