import fs from 'node:fs';

/**
 * Flush a directory entry after an atomic rename where the platform supports
 * directory fsync. Unsupported platforms/filesystems remain best-effort.
 *
 * @param {string} directoryPath
 */
export function fsyncDirectory(directoryPath) {
  let fd;
  try {
    fd = fs.openSync(directoryPath, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is unsupported on some platforms and filesystems.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Best-effort cleanup. */ }
    }
  }
}
