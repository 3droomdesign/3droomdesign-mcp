import { mkdir, realpath, rmdir } from 'node:fs/promises';
import lockfile from 'proper-lockfile';

const deleteDenied = new Set(['EPERM', 'EACCES', 'EROFS']);

function isDeleteDenied(error) {
  return deleteDenied.has(error?.code ?? error?.cause?.code) || /denied delete/i.test(error?.message ?? '');
}

async function checkLockRemoval(directory, { lockfilePath }) {
  const path = lockfilePath ?? (await realpath(directory)) + '.lock';
  // Probe beside the real lock. A fixed name avoids accumulating directories on hosts that deny removal.
  const probe = path + '.delete-probe';
  try {
    await mkdir(probe, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  try {
    await rmdir(probe);
  } catch (error) {
    // Another waiter can remove the probe between our mkdir and rmdir.
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function withFsLock(directory, options, task, lock = lockfile) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let unlock;
  try {
    unlock = await lock.lock(directory, { ...options, retries: 0 });
  } catch (error) {
    if (error.code !== 'ELOCKED' || !options.retries) throw error;
    // A restricted host can leave a lock behind. Check removal before spending the retry budget.
    await checkLockRemoval(directory, options);
    unlock = await lock.lock(directory, options);
  }
  try {
    return await task();
  } finally {
    try {
      await unlock();
    } catch (error) {
      // The task already ran while holding the lock. A stale lock can be removed by an unrestricted host.
      if (!isDeleteDenied(error)) throw error;
    }
  }
}
