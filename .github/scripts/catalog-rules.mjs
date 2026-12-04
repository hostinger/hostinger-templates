import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Bun migrates a package-lock.json faithfully (same installed packages as npm,
// checked on every template) but can't read a pnpm lockfile: it ignores it and
// resolves fresh versions from the ranges. So only a template that ships a
// package-lock.json may name bun in `deploy.packageManager`.
export function bunWithoutPackageLock(catalog, root = '.') {
  return (catalog.templates ?? [])
    .filter((entry) => entry.deploy?.packageManager === 'bun')
    .filter((entry) => !existsSync(join(root, 'templates', entry.id, 'package-lock.json')))
    .map((entry) => entry.id);
}

// A committed bun.lock beside package-lock.json breaks Dependabot's npm
// updater (it refuses a project with a bun.lock), and Hostinger would then
// pick the package manager from the lockfile instead of the catalog.
export function templatesWithBunLock(root = '.') {
  const dir = join(root, 'templates');
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'bun.lock')))
    .map((entry) => entry.name)
    .sort();
}
