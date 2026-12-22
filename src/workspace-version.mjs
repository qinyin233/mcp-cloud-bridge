import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

// Kept internal when the workspace response is serialized to JSON.
export const writeReceipt = Symbol('workspace write receipt');

export function fileStamp(stat) {
  if (!stat) return null;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs, stat.mode].join(':');
}

export function currentStamp(file) {
  return fileStamp(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }));
}

// Bound input before allocating and check both descriptor and path versions.
export function loadVersion(target, expected, max, text = true) {
  const { targetPath, relPosix } = target;
  const conflict = () => new Error('Version conflict: read ' + relPosix + ' again before making changes.');
  if (!target.existed) throw conflict();
  const before = fs.lstatSync(targetPath, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > max)
    throw new Error('Expected a single-link regular file within the write size limit.');
  const stamp = fileStamp(before);
  const fd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const snapshot = () => fileStamp(fs.fstatSync(fd, { bigint: true }));
    if (snapshot() !== stamp) throw conflict();
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const n = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!n) throw conflict();
      offset += n;
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    if (snapshot() !== stamp || currentStamp(targetPath) !== stamp || (expected != null && expected !== sha256))
      throw conflict();
    if (text && (data.includes(0) || !isUtf8(data))) throw new Error('Editing requires UTF-8 text.');
    return { data, mode: Number(before.mode & 0o777n), stamp, sha256 };
  } finally {
    fs.closeSync(fd);
  }
}
