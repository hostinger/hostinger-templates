import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createClient, lockfileVersion } from './github.mjs';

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

describe('rawStart', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function serve(chunks, { ok = true } = {}) {
    let cancelled = false;
    let pulled = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (pulled === chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(chunks[pulled]));
        pulled += 1;
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = async () => new Response(ok ? body : 'missing', { status: ok ? 200 : 404 });
    return { pulled: () => pulled, cancelled: () => cancelled };
  }

  it('stops reading once it has the bytes it needs', async () => {
    const stream = serve(['lockfileVersion: ', "'6.0'\n", 'x'.repeat(1024), 'never read']);
    const start = await createClient().rawStart('acme/app', 'abc', 'pnpm-lock.yaml', 20);
    assert.equal(start, "lockfileVersion: '6.0'\n");
    assert.ok(stream.pulled() < 4);
    assert.equal(stream.cancelled(), true);
  });

  it('returns a file shorter than the limit whole', async () => {
    serve(["lockfileVersion: '9.0'\n"]);
    assert.equal(await createClient().rawStart('acme/app', 'abc', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  });

  it('returns null when the file cannot be read', async () => {
    serve([], { ok: false });
    assert.equal(await createClient().rawStart('acme/app', 'abc', 'pnpm-lock.yaml'), null);
  });
});
