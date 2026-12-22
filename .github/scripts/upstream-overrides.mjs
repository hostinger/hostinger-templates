import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandEnv, packageManagerCommand } from './template-commands.mjs';
import { compareVersions, npmLockVersions, pnpmLockVersions } from './upstream-advisories.mjs';
import { actualEntries, dropFetchedCommit, expectedEntries, fetchCommit, isRegistryRange, parseWorkspaceOverride, readBlob, splitOverridesBlock, templateRoot } from './upstream-copy.mjs';

// Security overrides we added to a vendored template, carried over to the
// upstream commit the weekly sync moves it to. Dependabot can't restore one
// that is lost, because the vulnerable version is pinned by another package.

const PACKAGE_JSON = 'package.json';
const MANAGERS = {
  npm: {
    lockfile: 'package-lock.json',
    manifest: PACKAGE_JSON,
    lockVersions: npmLockVersions,
    read: (text) => JSON.parse(text).overrides ?? {},
    write: writePackageOverrides,
    relock: ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'],
  },
  pnpm: {
    lockfile: 'pnpm-lock.yaml',
    manifest: 'pnpm-workspace.yaml',
    lockVersions: pnpmLockVersions,
    read: readWorkspaceOverrides,
    write: writeWorkspaceOverrides,
    relock: ['install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'],
  },
};
const DIRECT_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const DEPENDENCY_FILES = [PACKAGE_JSON, ...Object.values(MANAGERS).flatMap(({ lockfile, manifest }) => [lockfile, manifest])];

// What the sync of id to commit must write to keep our overrides: files maps
// root paths to their new content, kept and dropped describe the overrides,
// and copyTree is the copy they were read from.
export function keepOverrides(gitDir, { id, source, commit, base = 'HEAD' }) {
  const commits = [source.commit, commit];
  try {
    commits.forEach((sha) => fetchCommit(gitDir, source.repository, sha));
    const [pinned, next] = commits.map((sha) => dependencyFiles(gitDir, expectedEntries(gitDir, sha, source.directory, source.exclude)));
    const plan = planOverrides({ pinned, copy: dependencyFiles(gitDir, actualEntries(gitDir, base, id)), next });
    const checked = { copyTree: copyTree(gitDir, base, id), files: {}, kept: [], dropped: [] };
    if (!plan) {
      return checked;
    }
    const { manager, files, kept, dropped } = plan;
    const { lockfile } = MANAGERS[manager];
    return { ...checked, files: kept.length ? { ...files, [lockfile]: relock(manager, { ...next, ...files }) } : {}, kept, dropped };
  } finally {
    commits.forEach((sha) => dropFetchedCommit(gitDir, sha));
  }
}

export function copyTree(gitDir, ref, id) {
  return execFileSync('git', ['rev-parse', `${ref}:${templateRoot(id)}`], { cwd: gitDir, encoding: 'utf8' }).trim();
}

// pinned and next are upstream's dependency files at the old and new pin, copy
// is ours. An override is ours when upstream didn't have it at the old pin.
export function planOverrides({ pinned, copy, next }) {
  const manager = managerOf(copy);
  const { lockfile, manifest, lockVersions, read, write } = MANAGERS[manager];
  const overridesIn = (files) => (files[manifest] === undefined ? {} : read(files[manifest]));
  const upstream = overridesIn(pinned);
  const own = Object.entries(overridesIn(copy)).filter(([key, value]) => !isDeepStrictEqual(value, upstream[key]));
  if (!own.length) {
    return null;
  }
  if (managerOf(next) !== manager || next[manifest] === undefined) {
    throw new Error(`upstream no longer ships ${manifest} with ${lockfile}, so our overrides can't be carried over (${own.map(describe).join(', ')}); import it by hand`);
  }

  const versions = lockVersions(next[lockfile]);
  const needed = own.filter(([key, value]) => isNeeded(key, value, versions));
  const dropped = own.filter((override) => !needed.includes(override));
  const kept = needed.map(([key, value]) => [narrowKey(key, value, versions), value]);
  return {
    manager,
    files: kept.length ? write(next, Object.fromEntries(kept)) : {},
    kept: kept.map(describe),
    dropped: dropped.map(describe),
  };
}

// Upstream still resolves the package below the version our override asks for.
// An unconditional override that is no longer needed would hold upstream back.
function isNeeded(key, value, versions) {
  if (typeof value === 'object') {
    return Object.entries(value).some(([nested, range]) => isNeeded(nested === '.' ? key : nested, range, versions));
  }
  return minimumVersion(value) === null || [...(versions.get(packageName(key)) ?? [])].some((version) => isBelow(version, value));
}

// An override for every copy would pull the ones upstream already resolves at
// or above its minimum back down, so then it targets only the older copies.
function narrowKey(key, value, versions) {
  const minimum = typeof value === 'string' ? minimumVersion(value) : null;
  const hasSafeCopy = minimum !== null && [...(versions.get(key) ?? [])].some((version) => !isBelow(version, value));
  return hasSafeCopy ? `${key}@<${minimum}` : key;
}

function isBelow(version, range) {
  const minimum = minimumVersion(range);
  return minimum !== null && compareVersions(version, minimum) < 0;
}

// Null for a range without one clear lower bound.
function minimumVersion(range) {
  return range.match(/^\s*(?:\^|~|>=|=)?\s*v?(\d+(?:\.\d+){0,2})[^|]*$/)?.[1] ?? null;
}

// "name", "name@range" or pnpm's "parent@range>name@range". Like pnpm, a ">"
// that follows a space, "|" or "@" belongs to a range.
function packageName(key) {
  const parent = key.search(/[^ |@]>/);
  const selector = parent === -1 ? key : key.slice(parent + 2);
  const range = selector.indexOf('@', 1);
  return range === -1 ? selector : selector.slice(0, range);
}

function managerOf(files) {
  return Object.keys(MANAGERS).find((manager) => files[MANAGERS[manager].lockfile] !== undefined) ?? null;
}

function writePackageOverrides(files, overrides) {
  const { [PACKAGE_JSON]: text, 'package-lock.json': lockfile } = files;
  const manifest = JSON.parse(text);
  const lock = JSON.parse(lockfile);
  const packages = lock.packages ?? {};
  for (const [key, range] of Object.entries(overrides).filter(([, value]) => typeof value === 'string')) {
    const name = packageName(key);
    const field = DIRECT_FIELDS.find((candidate) => manifest[candidate]?.[name]);
    const resolved = packages[`node_modules/${name}`]?.version;
    if (field && resolved) {
      manifest[field][name] = directRange(manifest[field][name], range, resolved);
    }
  }
  dropOldCopies(packages, overrides);
  const indent = text.match(/^\{\r?\n([ \t]+)/)?.[1] ?? 2;
  return {
    [PACKAGE_JSON]: `${JSON.stringify({ ...manifest, overrides: { ...manifest.overrides, ...overrides } }, null, indent)}\n`,
    'package-lock.json': `${JSON.stringify(lock, null, 2)}\n`,
  };
}

// npm can leave a locked copy in place that a new override rules out, so those
// copies and what is nested in them go before npm resolves the lockfile again.
function dropOldCopies(packages, overrides, parent) {
  for (const [key, range] of Object.entries(overrides)) {
    const name = key === '.' ? parent : packageName(key);
    if (typeof range === 'object') {
      dropOldCopies(packages, range, name);
      continue;
    }
    const old = Object.keys(packages).filter((path) => path.endsWith(`node_modules/${name}`) && packages[path].version && isBelow(packages[path].version, range));
    Object.keys(packages)
      .filter((path) => old.some((copy) => `${path}/`.startsWith(`${copy}/`)))
      .forEach((path) => delete packages[path]);
  }
}

// npm refuses an override that also matches a direct dependency declared with
// another range, so that range may not allow versions below the override's.
function directRange(declared, range, resolved) {
  const minimum = minimumVersion(declared);
  if (!isRegistryRange(declared) || (minimum !== null && !isBelow(minimum, range))) {
    return declared;
  }
  return isBelow(resolved, range) ? range : `^${resolved}`;
}

function readWorkspaceOverrides(text) {
  return Object.fromEntries(overridesBlock(text).overrides.map(parseWorkspaceOverride).filter(Boolean));
}

function writeWorkspaceOverrides({ 'pnpm-workspace.yaml': text }, overrides) {
  const block = overridesBlock(text);
  const upstream = block.overrides.filter((line) => !Object.hasOwn(overrides, parseWorkspaceOverride(line)?.[0] ?? ''));
  const own = Object.entries(overrides).map(([key, range]) => `  '${key}': '${range}'`);
  return { 'pnpm-workspace.yaml': `${[block.rest, 'overrides:', ...upstream, ...own].filter(Boolean).join('\n')}\n` };
}

function overridesBlock(text) {
  const block = splitOverridesBlock(text);
  if (!block) {
    throw new Error('pnpm-workspace.yaml has more than one overrides block');
  }
  return block;
}

function describe([key, value]) {
  return `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`;
}

function dependencyFiles(gitDir, entries) {
  return Object.fromEntries(
    entries.filter((entry) => DEPENDENCY_FILES.includes(entry.path)).map((entry) => [entry.path, readBlob(gitDir, entry.sha).toString('utf8')]),
  );
}

// These are upstream's files, so the package manager sees nothing else: no
// .npmrc or pnpmfile of theirs, no scripts, and none of our environment.
function relock(manager, files) {
  const home = mkdtempSync(join(tmpdir(), 'upstream-overrides-'));
  const project = join(home, 'project');
  try {
    mkdirSync(project);
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(project, name), text);
    }
    const [command, args] = packageManagerCommand(manager, MANAGERS[manager].relock);
    const result = spawnSync(command, args, { cwd: project, encoding: 'utf8', env: commandEnv({ HOME: home }, { env: { PATH: process.env.PATH } }) });
    if (result.status !== 0) {
      throw new Error(`${manager} can't resolve upstream's lockfile with our overrides: ${(result.error?.message ?? (result.stderr || result.stdout)).replace(/\s+/g, ' ').trim().slice(-500)}`);
    }
    return readFileSync(join(project, MANAGERS[manager].lockfile), 'utf8');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
