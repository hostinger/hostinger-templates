import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lockfileVersion } from './github.mjs';

describe('lockfileVersion', () => {
  for (const [name, start, expected] of [
    ['pnpm 8', "lockfileVersion: '6.0'\n\nsettings:\n", '6.0'],
    ['pnpm 11 and later, which open with a document marker', "---\nlockfileVersion: '9.0'\n\nimporters:\n", '9.0'],
    ['pnpm 7, unquoted', 'lockfileVersion: 5.4\n\nspecifiers:\n', '5.4'],
    ['a file without the field', 'importers:\n', null],
    ['no file', null, null],
  ]) {
    it(`reads ${name}`, () => {
      assert.equal(lockfileVersion(start), expected);
    });
  }
});
