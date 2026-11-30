import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withFsLock } from '../src/fslock.js';

const eperm = () => Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
const elocked = () => Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' });

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), '3dr-lock-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('a lock that cannot be released still returns the task result', async (t) => {
  const path = await directory(t);
  const attempts = [];
  const lock = {
    lock: async (_path, options) => {
      attempts.push(options);
      return async () => {
        throw eperm();
      };
    },
  };
  assert.equal(await withFsLock(path, { retries: 650 }, async () => 'saved', lock), 'saved');
  assert.equal(attempts.length, 1);
});

test('a lock that cannot be taken runs the task without waiting for the retry budget', async (t) => {
  const path = await directory(t);
  const attempts = [];
  const lock = {
    lock: async (_path, options) => {
      attempts.push(options);
      throw eperm();
    },
  };
  assert.equal(await withFsLock(path, { retries: 650 }, async () => 'ran', lock), 'ran');
  assert.deepEqual(attempts, [{ retries: 0 }]);
});

test('an unrelated lock failure is still reported', async (t) => {
  const path = await directory(t);
  let ran = false;
  const lock = {
    lock: async () => {
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    },
  };
  await assert.rejects(
    withFsLock(path, {}, async () => {
      ran = true;
    }, lock),
    /input\/output error/,
  );
  assert.equal(ran, false);
});

test('a genuine holder is waited for when this directory can release a lock', async (t) => {
  const path = await directory(t);
  const attempts = [];
  let releases = 0;
  const lock = {
    lock: async (_path, options) => {
      attempts.push(options);
      if (attempts.length === 1) throw elocked();
      return async () => {
        releases += 1;
      };
    },
  };
  assert.equal(await withFsLock(path, { retries: 650 }, async () => 'waited', lock), 'waited');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], { retries: 650 });
  assert.equal(releases, 1);
});

test('a holder is not waited for when this directory cannot release a lock', async (t) => {
  const path = await directory(t);
  // Occupy the probe path so removal itself fails, which is what a read-only or
  // deletion-denying filesystem looks like from here.
  await mkdir(path, { recursive: true });
  await writeFile(join(path, '.delete-probe'), 'occupied');
  const attempts = [];
  const lock = {
    lock: async (_path, options) => {
      attempts.push(options);
      throw elocked();
    },
  };
  assert.equal(await withFsLock(path, { retries: 650 }, async () => 'ran', lock), 'ran');
  assert.equal(attempts.length, 1);
});
