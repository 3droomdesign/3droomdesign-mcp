import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import lockfile from 'proper-lockfile';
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

test('a lock permission error stops before running the protected task', async (t) => {
  const path = await directory(t);
  const attempts = [];
  const lock = {
    lock: async (_path, options) => {
      attempts.push(options);
      throw eperm();
    },
  };
  await assert.rejects(
    withFsLock(path, { retries: 650 }, () => assert.fail('Task entered without a lock'), lock),
    { code: 'EPERM' },
  );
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

test('a failed removal probe never allows the task to bypass the lock', async (t) => {
  const path = await directory(t);
  const lockfilePath = join(path, 'local.lock');
  await writeFile(lockfilePath + '.delete-probe', 'occupied');
  const attempts = [];
  const lock = {
    lock: async (_path, options) => {
      attempts.push(options);
      throw elocked();
    },
  };
  await assert.rejects(
    withFsLock(path, { lockfilePath, retries: 650 }, () => assert.fail('Task entered without a lock'), lock),
    { code: 'ENOTDIR' },
  );
  assert.equal(attempts.length, 1);
});

test('concurrent waiters all respect a real, held filesystem lock', { timeout: 5000 }, async (t) => {
  const path = await directory(t);
  const options = {
    lockfilePath: join(path, 'local.lock'),
    retries: { retries: 100, factor: 1, minTimeout: 10 },
  };
  const acquired = Promise.withResolvers();
  const release = Promise.withResolvers();
  let holding = false;
  const holder = withFsLock(path, options, async () => {
    holding = true;
    acquired.resolve();
    await release.promise;
    holding = false;
  });
  await acquired.promise;
  const count = 4;
  const waiting = Promise.withResolvers();
  let attempts = 0;
  const lock = {
    lock: (directory, opts) => {
      if (opts.retries && ++attempts === count) waiting.resolve();
      return lockfile.lock(directory, opts);
    },
  };
  const waiters = Array.from({ length: count }, () =>
    withFsLock(path, options, () => assert.equal(holding, false, 'Task entered before lock release'), lock),
  );
  try {
    await Promise.race([waiting.promise, Promise.race(waiters)]);
    assert.equal(attempts, count);
  } finally {
    release.resolve();
    await Promise.allSettled([holder, ...waiters]);
  }
  await Promise.all([holder, ...waiters]);
});
