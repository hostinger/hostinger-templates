#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GITHUB_API = 'https://api.github.com';
const NPM_REGISTRY = 'https://registry.npmjs.org';
const OSV_API = 'https://api.osv.dev/v1';
const REQUEST_CONCURRENCY = 8;
const ONE_SECOND_IN_MS = 1000;
const SECONDARY_LIMIT_BACKOFF_MS = 30 * ONE_SECOND_IN_MS;
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60 * ONE_SECOND_IN_MS;
const MAX_RATE_LIMIT_RETRIES = 3;
const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'unknown'];

export function compareVersions(left, right) {
  const parse = (version) => version.split('-')[0].split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(left), parse(right)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
}

const COMPARATOR = /(>=|<=|>|<|=)?\s*v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)/g;

export function parseRange(range) {
  if (!range?.trim()) {
    return null;
  }
  const [comparators] = range.split(';');
  const alternatives = comparators.split('||').map((alternative) => {
    if (alternative.replace(COMPARATOR, '').replace(/[\s,]/g, '') !== '') {
      return null;
    }
    return [...alternative.matchAll(COMPARATOR)].map(([, operator = '=', bound]) => ({ operator, bound }));
  });
  return alternatives.every((comparators) => comparators?.length > 0) ? alternatives : null;
}

export function satisfiesRange(version, range) {
  return (parseRange(range) ?? []).some((comparators) =>
    comparators.every(({ operator, bound }) => {
      const order = compareVersions(version, bound);
      return {
        '>=': order >= 0,
        '<=': order <= 0,
        '>': order > 0,
        '<': order < 0,
        '=': order === 0,
      }[operator];
    }),
  );
}

export function githubRepoFromRepository(repository) {
  const url = typeof repository === 'string' ? repository : repository?.url;
  if (!url) {
    return null;
  }
  const shorthand = url.match(/^(?:github:)?([\w.-]+)\/([\w.-]+)$/);
  const full = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[#/].*)?$/);
  const [, owner, name] = shorthand ?? full ?? [];
  return owner && name ? `${owner}/${name}`.toLowerCase() : null;
}

function addVersion(versions, name, version) {
  if (!name || !version) {
    return;
  }
  if (!versions.has(name)) {
    versions.set(name, new Set());
  }
  versions.get(name).add(version);
}

export function npmLockVersions(lockText) {
  const versions = new Map();
  for (const [path, entry] of Object.entries(JSON.parse(lockText).packages ?? {})) {
    if (path && !entry.link) {
      addVersion(versions, entry.name ?? path.split('node_modules/').at(-1), entry.version);
    }
  }
  return versions;
}

export function pnpmLockVersions(lockText) {
  const versions = new Map();
  for (const line of lockText.split('\n')) {
    const match = line.match(/^ {2}'?(@?[^@'\s]+)@(\d[^('":\s]*)/);
    if (match) {
      addVersion(versions, match[1], match[2]);
    }
  }
  return versions;
}

export function readTemplates(root) {
  const templatesDir = join(root, 'templates');
  return readdirSync(templatesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(templatesDir, entry.name, 'package.json')))
    .map((entry) => {
      const dir = join(templatesDir, entry.name);
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const versions = new Map();
      const lockfiles = [
        ['package-lock.json', npmLockVersions],
        ['pnpm-lock.yaml', pnpmLockVersions],
      ];
      for (const [file, parse] of lockfiles) {
        if (existsSync(join(dir, file))) {
          for (const [name, found] of parse(readFileSync(join(dir, file), 'utf8'))) {
            found.forEach((version) => addVersion(versions, name, version));
          }
        }
      }
      return {
        id: entry.name,
        directDependencies: Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }),
        versions,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function findAffected(advisories, templates) {
  const findings = [];
  for (const advisory of advisories) {
    if (advisory.withdrawn_at) {
      continue;
    }
    const hits = [];
    for (const template of templates) {
      for (const vulnerability of advisory.vulnerabilities ?? []) {
        if (vulnerability.package?.ecosystem !== 'npm') {
          continue;
        }
        const name = vulnerability.package.name;
        const range = vulnerability.vulnerable_version_range;
        const readable = parseRange(range) !== null;
        for (const version of template.versions.get(name) ?? []) {
          if (!readable || satisfiesRange(version, range)) {
            hits.push({
              template: template.id,
              name,
              version,
              patched: vulnerability.patched_versions || 'no fixed version listed',
              unreadableRange: readable ? null : String(range ?? ''),
            });
          }
        }
      }
    }
    if (hits.length > 0) {
      findings.push({ advisory, hits });
    }
  }
  return findings;
}

export function renderReport(findings) {
  if (findings.length === 0) {
    return '';
  }
  const severityRank = (advisory) => SEVERITY_ORDER.indexOf(advisory.severity ?? 'unknown');
  const sections = [...findings]
    .sort((a, b) => severityRank(a.advisory) - severityRank(b.advisory))
    .map(({ advisory, hits }) => {
      const title = `### [${advisory.ghsa_id}](${advisory.html_url}) ${advisory.summary}`;
      const meta = `Severity: ${advisory.severity ?? 'unknown'}. CVE: ${advisory.cve_id ?? 'none'}. Published: ${advisory.published_at?.slice(0, 10)}.`;
      const rows = hits.map((hit) =>
        hit.unreadableRange === null
          ? `- \`${hit.template}\`: \`${hit.name}@${hit.version}\`, fixed in ${hit.patched}`
          : `- \`${hit.template}\`: \`${hit.name}@${hit.version}\`, check by hand: the range \`${hit.unreadableRange}\` could not be read`,
      );
      return [title, '', meta, '', ...new Set(rows)].join('\n');
    });
  return [
    'Upstream repository advisories that affect a template lockfile and are not in the GitHub Advisory Database yet, so Dependabot raises no alert and opens no PR for them.',
    '',
    sections.join('\n\n'),
    '',
    'Upgrade the listed templates by hand (`npm run bump -- <package> <version>`). Once GitHub reviews an advisory, Dependabot takes it over and it drops off this list. This issue closes on the next run with nothing to report.',
  ].join('\n');
}

async function mapWithConcurrency(items, worker, concurrency = REQUEST_CONCURRENCY) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

function githubHeaders() {
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN) {
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

export function rateLimitWaitMs(status, headers, attempt, now = Date.now()) {
  if (status !== 403 && status !== 429) {
    return null;
  }
  const retryAfterSeconds = Number(headers.get('retry-after'));
  if (retryAfterSeconds > 0) {
    return retryAfterSeconds * ONE_SECOND_IN_MS;
  }
  const resetSeconds = Number(headers.get('x-ratelimit-reset'));
  if (headers.get('x-ratelimit-remaining') === '0' && resetSeconds > 0) {
    return Math.max(resetSeconds * ONE_SECOND_IN_MS - now, 0) + ONE_SECOND_IN_MS;
  }
  return status === 429 ? 2 ** attempt * SECONDARY_LIMIT_BACKOFF_MS : null;
}

async function githubGet(url) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, { headers: githubHeaders() });
    const waitMs = rateLimitWaitMs(response.status, response.headers, attempt);
    if (waitMs === null || attempt >= MAX_RATE_LIMIT_RETRIES || waitMs > MAX_RATE_LIMIT_WAIT_MS) {
      return response;
    }
    console.error(`${url}: GitHub returned ${response.status}, retrying in ${Math.round(waitMs / ONE_SECOND_IN_MS)}s: ${await response.text()}`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

async function githubError(subject, response) {
  return new Error(`${subject}: GitHub returned ${response.status}: ${await response.text()}`);
}

async function repositoryOf(packageName) {
  const response = await fetch(`${NPM_REGISTRY}/${packageName.replace('/', '%2F')}/latest`);
  if (!response.ok) {
    return null;
  }
  return githubRepoFromRepository((await response.json()).repository);
}

export function nextPageUrl(linkHeader) {
  return linkHeader?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
}

async function publishedAdvisories(repo) {
  const advisories = [];
  let url = `${GITHUB_API}/repos/${repo}/security-advisories?state=published&per_page=100`;
  while (url) {
    const response = await githubGet(url);
    if (response.status === 404) {
      return advisories;
    }
    if (!response.ok) {
      throw await githubError(`${repo} security advisories`, response);
    }
    advisories.push(...(await response.json()));
    url = nextPageUrl(response.headers.get('link'));
  }
  return advisories;
}

async function isInAdvisoryDatabase(ghsaId) {
  const response = await fetch(`${OSV_API}/vulns/${ghsaId}`);
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    throw new Error(`${ghsaId}: OSV returned ${response.status}: ${await response.text()}`);
  }
  return true;
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const templates = readTemplates(root);
  const packageNames = [...new Set(templates.flatMap((template) => template.directDependencies))].sort();
  const repos = [...new Set((await mapWithConcurrency(packageNames, repositoryOf)).filter(Boolean))].sort();
  const advisories = (await mapWithConcurrency(repos, publishedAdvisories)).flat();
  const affected = findAffected(advisories, templates);
  const inDatabase = await mapWithConcurrency(affected, ({ advisory }) => isInAdvisoryDatabase(advisory.ghsa_id));
  const unreviewed = affected.filter((_, index) => !inDatabase[index]);
  console.error(
    `Checked ${advisories.length} advisories from ${repos.length} repositories for ${packageNames.length} direct dependencies of ${templates.length} templates: ${affected.length} affect a lockfile, ${unreviewed.length} not in the Advisory Database.`,
  );
  process.stdout.write(renderReport(unreviewed));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
