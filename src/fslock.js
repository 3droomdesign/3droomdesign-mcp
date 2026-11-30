import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

// proper-lockfile takes a lock by creating a "<path>.lock" directory and releases it
// by removing that directory again. Some sandboxes and managed runners deny file
// deletion outright, so releasing a lock throws EPERM and taking over a stale lock
// throws too. Detect that specific condition and run the task without a cross-process
// lock instead of failing every credential operation.
const deleteDenied = new Set(['EPERM', 'EPROTO', 'EACCES', 'ENOTEMPTY', 'EBUSY', 'EISDIR']);

function looksLikeDeleteDenied(error) {
  const code = error?.code ?? error?.cause?.code;
  if (deleteDenied.has(code)) return true;
  return /denied delete|operation not permitted/i.test(String(error?.message ?? ''));
}

// Deletion support is a property of the filesystem, not the process.
const deletionSupport = new Map();

// A lock that cannot be released must not burn the caller's patience: proper-lockfile
// treats a recent leftover lock as held and would wait out its full retry budget
// (minutes) before giving up. Check once per directory whether deletion works.
async function canDelete(directory) {
  const known = deletionSupport.get(directory);
  if (known !== undefined) return known;
  // Reuse one fixed name so a directory that cannot be removed never accumulates.
  const probe = join(directory, '.delete-probe');
  let supported = true;
  try {
    await mkdir(probe);
  } catch (error) {
    supported = error?.code === 'EEXIST';
  }
  if (supported) {
    try {
      await rmdir(probe);
    } catch {
      supported = false;
    }
  }
  deletionSupport.set(directory, supported);
  return supported;
}

export async function withFsLock(directory, options, task, lock = lockfile) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let unlock;
  try {
    // Ask once without waiting: a lock that cannot be released must not spend the
    // caller's patience, and a ten-minute device authorization is a legitimate wait.
    unlock = await lock.lock(directory, { ...options, retries: 0 });
  } catch (error) {
    if (looksLikeDeleteDenied(error)) return task();
    if (error?.code !== 'ELOCKED') throw error;
    // Another host may genuinely hold the lock, but only wait for it when this
    // directory can release a lock again.
    if (!(await canDelete(directory))) return task();
    try {
      unlock = await lock.lock(directory, options);
    } catch (retryError) {
      if (looksLikeDeleteDenied(retryError)) return task();
      throw retryError;
    }
  }
  let result;
  try {
    result = await task();
  } finally {
    try {
      await unlock();
    } catch (error) {
      if (!looksLikeDeleteDenied(error)) throw error;
    }
  }
  return result;
}
