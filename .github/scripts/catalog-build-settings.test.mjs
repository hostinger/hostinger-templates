import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogBuildSettings } from './catalog-build-settings.mjs';

test('the catalog deploy block becomes the API build settings, including the package manager', () => {
  assert.deepEqual(
    catalogBuildSettings({ appType: 'vite', buildCommand: 'build', outputDirectory: 'out', nodeVersion: 24, packageManager: 'bun' }),
    { app_type: 'vite', build_script: 'build', output_directory: 'out', node_version: 24, package_manager: 'bun' },
  );
});

test('empty values and a missing block override nothing', () => {
  assert.deepEqual(catalogBuildSettings({ outputDirectory: '', entryFile: '' }), {});
  assert.deepEqual(catalogBuildSettings(), {});
});
