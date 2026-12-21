import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  findAffected,
  githubRepoFromRepository,
  nextPageUrl,
  npmLockVersions,
  parseRange,
  pnpmLockVersions,
  rateLimitWaitMs,
  readTemplates,
  renderReport,
  satisfiesRange,
} from './upstream-advisories.mjs';

const nuxtRouteRuleAdvisory = {
  ghsa_id: 'GHSA-vrh2-cfcx-c3fg',
  html_url: 'https://github.com/nuxt/nuxt/security/advisories/GHSA-vrh2-cfcx-c3fg',
  summary: 'Repeated or leading encoded slash bypasses route rules on catch-all page routes',
  severity: 'medium',
  cve_id: null,
  published_at: '2026-11-24T15:14:03Z',
  withdrawn_at: null,
  vulnerabilities: [
    { package: { ecosystem: 'npm', name: 'nuxt' }, vulnerable_version_range: '>= 4.0.0, < 4.7.0', patched_versions: '4.7.0' },
    { package: { ecosystem: 'npm', name: 'nuxt' }, vulnerable_version_range: '>= 3.0.0, < 4.0.0', patched_versions: null },
    {
      package: { ecosystem: 'npm', name: '@nuxt/nitro-server' },
      vulnerable_version_range: '>= 4.2.0, < 4.7.0',
      patched_versions: '4.7.0',
    },
  ],
};

const template = (id, packages) => ({
  id,
  directDependencies: [],
  versions: new Map(Object.entries(packages).map(([name, version]) => [name, new Set([version])])),
});

test('ranges use the Advisory Database comparator format', () => {
  assert.ok(satisfiesRange('4.6.4', '>= 4.0.0, < 4.7.0'));
  assert.ok(!satisfiesRange('4.7.0', '>= 4.0.0, < 4.7.0'));
  assert.ok(!satisfiesRange('3.21.0', '>= 4.0.0, < 4.7.0'));
  assert.ok(satisfiesRange('1.2.3', '= 1.2.3'));
  assert.ok(satisfiesRange('0.9.0', '<= 1.0.0'));
  assert.ok(!satisfiesRange('1.0.0', ''));
  assert.ok(satisfiesRange('8.3.4', '>=8.3.0,<=8.3.6'));
});

test('maintainer-typed ranges without commas or with alternatives are read too', () => {
  assert.ok(satisfiesRange('3.5.0', '>= 3.0.0 < 4.0.0'));
  assert.ok(!satisfiesRange('4.0.0', '>= 3.0.0 < 4.0.0'));
  assert.ok(satisfiesRange('2.0.5', '< 1.0.0 || >= 2.0.0, < 2.1.0'));
  assert.ok(!satisfiesRange('1.5.0', '< 1.0.0 || >= 2.0.0, < 2.1.0'));
  assert.equal(parseRange('4.x'), null);
  assert.equal(parseRange('all versions'), null);
  assert.equal(parseRange('< 2.0.0 || latest'), null);
});

test('a note after a semicolon does not make a range unreadable', () => {
  assert.ok(satisfiesRange('3.9.6', '>=3.9.0, <=3.9.9; 3.9.9 tested'));
  assert.ok(!satisfiesRange('3.10.3', '>=3.9.0, <=3.9.9; 3.9.9 tested'));
  assert.ok(!satisfiesRange('3.8.3', '>=3.9.0, <=3.9.9; 3.9.9 tested'));
  assert.equal(parseRange('; 3.9.9 tested'), null);
});

test('an unreadable range is reported for every template using the package, to be checked by hand', () => {
  const advisory = {
    ...nuxtRouteRuleAdvisory,
    vulnerabilities: [{ package: { ecosystem: 'npm', name: 'nuxt' }, vulnerable_version_range: '4.x', patched_versions: '4.7.0' }],
  };
  const report = renderReport(findAffected([advisory], [template('the-rooms', { nuxt: '4.6.4' }), template('astrowind', { astro: '7.2.9' })]));
  assert.match(report, /- `the-rooms`: `nuxt@4\.6\.4`, check by hand: the range `4\.x` could not be read/);
  assert.ok(!report.includes('astrowind'));
});

test('GitHub repositories are read from every npm repository format', () => {
  assert.equal(githubRepoFromRepository({ url: 'git+https://github.com/nuxt/nuxt.git', directory: 'packages/nuxt' }), 'nuxt/nuxt');
  assert.equal(githubRepoFromRepository('github:withastro/astro'), 'withastro/astro');
  assert.equal(githubRepoFromRepository('vitejs/vite'), 'vitejs/vite');
  assert.equal(githubRepoFromRepository('git@github.com:Vercel/next.js.git'), 'vercel/next.js');
  assert.equal(githubRepoFromRepository({ url: 'https://gitlab.com/owner/repo.git' }), null);
  assert.equal(githubRepoFromRepository(undefined), null);
});

test('npm lockfiles list every installed version, nested ones included', () => {
  const versions = npmLockVersions(
    JSON.stringify({
      packages: {
        '': { name: 'the-rooms' },
        'node_modules/nuxt': { version: '4.6.4' },
        'node_modules/nuxt/node_modules/@nuxt/vite-server': { version: '4.6.4' },
        'node_modules/birpc': { version: '4.2.0' },
        'node_modules/foo/node_modules/birpc': { version: '2.9.0' },
        'node_modules/local': { link: true, resolved: '../local' },
      },
    }),
  );
  assert.deepEqual([...versions.get('nuxt')], ['4.6.4']);
  assert.deepEqual([...versions.get('@nuxt/vite-server')], ['4.6.4']);
  assert.deepEqual([...versions.get('birpc')].sort(), ['2.9.0', '4.2.0']);
  assert.ok(!versions.has('local'));
});

test('pnpm lockfiles list package keys, scoped and peer-suffixed ones included', () => {
  const versions = pnpmLockVersions(
    [
      'packages:',
      '',
      "  '@astrojs/check@0.9.4':",
      '    resolution: {integrity: sha512-x}',
      '',
      '  astro@7.2.9:',
      '',
      'snapshots:',
      '',
      "  '@astrojs/check@0.9.4(typescript@5.9.3)':",
      '    dependencies:',
      '      typescript: 5.9.3',
    ].join('\n'),
  );
  assert.deepEqual([...versions.get('@astrojs/check')], ['0.9.4']);
  assert.deepEqual([...versions.get('astro')], ['7.2.9']);
  assert.ok(!versions.has('typescript'));
});

test('an advisory is reported for each template whose lockfile is in range', () => {
  const findings = findAffected(
    [nuxtRouteRuleAdvisory],
    [
      template('the-rooms', { nuxt: '4.6.4', '@nuxt/nitro-server': '4.6.4' }),
      template('overlap', { nuxt: '4.7.1', '@nuxt/nitro-server': '4.7.1' }),
      template('astrowind', { astro: '7.2.9' }),
    ],
  );
  assert.equal(findings.length, 1);
  assert.deepEqual(
    findings[0].hits.map((hit) => `${hit.template} ${hit.name}@${hit.version} -> ${hit.patched}`),
    ['the-rooms nuxt@4.6.4 -> 4.7.0', 'the-rooms @nuxt/nitro-server@4.6.4 -> 4.7.0'],
  );
});

test('withdrawn and non-npm advisories are ignored', () => {
  const pipAdvisory = {
    ...nuxtRouteRuleAdvisory,
    vulnerabilities: [{ package: { ecosystem: 'pip', name: 'nuxt' }, vulnerable_version_range: '< 9.0.0' }],
  };
  const withdrawn = { ...nuxtRouteRuleAdvisory, withdrawn_at: '2026-11-25T00:00:00Z' };
  assert.deepEqual(findAffected([pipAdvisory, withdrawn], [template('the-rooms', { nuxt: '4.6.4' })]), []);
});

test('the report names the advisory, the template and the fixed version, and is empty with nothing to report', () => {
  const report = renderReport(findAffected([nuxtRouteRuleAdvisory], [template('the-rooms', { nuxt: '4.6.4' })]));
  assert.match(report, /\[GHSA-vrh2-cfcx-c3fg\]\(https:\/\/github\.com\/nuxt\/nuxt\/security\/advisories\/GHSA-vrh2-cfcx-c3fg\)/);
  assert.match(report, /- `the-rooms`: `nuxt@4\.6\.4`, fixed in 4\.7\.0/);
  assert.equal(renderReport([]), '');
});

test('the most severe advisories come first', () => {
  const critical = { ...nuxtRouteRuleAdvisory, ghsa_id: 'GHSA-crit-crit-crit', severity: 'critical' };
  const report = renderReport(findAffected([nuxtRouteRuleAdvisory, critical], [template('the-rooms', { nuxt: '4.6.4' })]));
  assert.ok(report.indexOf('GHSA-crit-crit-crit') < report.indexOf('GHSA-vrh2-cfcx-c3fg'));
});

test('templates are the folders with a package.json, with their direct dependencies and lockfile versions', () => {
  const root = mkdtempSync(join(tmpdir(), 'upstream-advisories-'));
  try {
    const roomsDir = join(root, 'templates', 'the-rooms');
    mkdirSync(roomsDir, { recursive: true });
    mkdirSync(join(root, 'templates', 'notes'), { recursive: true });
    writeFileSync(join(roomsDir, 'package.json'), JSON.stringify({ dependencies: { nuxt: '^4.6.4' }, devDependencies: { eslint: '^9' } }));
    writeFileSync(join(roomsDir, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/nuxt': { version: '4.6.4' } } }));
    const [rooms, ...rest] = readTemplates(root);
    assert.equal(rest.length, 0);
    assert.equal(rooms.id, 'the-rooms');
    assert.deepEqual(rooms.directDependencies, ['nuxt', 'eslint']);
    assert.deepEqual([...rooms.versions.get('nuxt')], ['4.6.4']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('advisory pages are followed through the Link header', () => {
  const next = 'https://api.github.com/repositories/1/security-advisories?state=published&per_page=100&after=abc';
  assert.equal(nextPageUrl(`<${next}>; rel="next", <https://api.github.com/x>; rel="prev"`), next);
  assert.equal(nextPageUrl('<https://api.github.com/x>; rel="prev"'), null);
  assert.equal(nextPageUrl(null), null);
});

test('rate-limited requests wait for Retry-After, the limit reset or a growing backoff, and other 403s fail at once', () => {
  const headers = (entries) => new Headers(entries);
  assert.equal(rateLimitWaitMs(404, headers({}), 0), null);
  assert.equal(rateLimitWaitMs(403, headers({ 'retry-after': '60' }), 0), 60_000);
  assert.equal(rateLimitWaitMs(403, headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1100' }), 0, 1_000_000), 101_000);
  assert.equal(rateLimitWaitMs(429, headers({}), 0), 30_000);
  assert.equal(rateLimitWaitMs(429, headers({}), 2), 120_000);
  assert.equal(rateLimitWaitMs(403, headers({}), 0), null);
});
