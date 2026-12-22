// Stream bounded chunks. Keep incomplete UTF-8 lines as bytes across chunk boundaries.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export function scanText(file, { lineBytes, chunkBytes = 65536, hash = false, deadline, maxBytes, startLine = 1, startByte = 0 }, onLine) {
  const fd = fs.openSync(file, 'r');
  try {
    const first = fs.fstatSync(fd);
    if (!first.isFile()) throw new Error('Target must be a regular file.');
    if (first.size > maxBytes) throw new Error('File exceeds scan budget.');
    const digest = hash ? crypto.createHash('sha256') : null;
    const block = Buffer.allocUnsafe(Math.min(65536, Math.max(1, chunkBytes)));
    let carry = Buffer.alloc(0),
      tooLong = false,
      number = 0,
      offset = 0;
    // Skip only on the requested line. Continue hashing the entire file and
    // keep at most one page, even if the caller resumes far into a long line.
    let skip = startByte, seeking = startByte > 0;
    function seek(bytes) {
      if (!seeking || number + 1 !== startLine) return bytes;
      const n = Math.min(skip, bytes.length);
      skip -= n;
      if (n < bytes.length) {
        if ((bytes[n] & 0xc0) === 0x80) throw new Error('start_byte must be on a UTF-8 character boundary.');
        seeking = false;
      }
      return bytes.subarray(n);
    }
    function append(bytes) {
      if (tooLong) return;
      const n = Math.min(bytes.length, lineBytes - carry.length);
      tooLong = bytes.length > n;
      if (n) carry = Buffer.concat([carry, bytes.subarray(0, n)]);
    }
    function emit(bytes, last = false) {
      if ((number & 4095) === 0 && Date.now() > deadline) throw new Error('Scan time limit reached.');
      bytes = seek(bytes);
      if (number + 1 === startLine && skip) throw new Error('start_byte exceeds line length.');
      let line;
      if (carry.length || tooLong) {
        append(bytes);
        line = carry;
        carry = Buffer.alloc(0);
      } else {
        tooLong = bytes.length > lineBytes;
        line = bytes.subarray(0, lineBytes);
      }
      if (!tooLong && line.at(-1) === 13) line = line.subarray(0, -1);
      const decoded = tooLong ? new StringDecoder('utf8').write(line) : line.toString('utf8');
      const stop = onLine(decoded, ++number, tooLong, last);
      tooLong = false;
      return stop;
    }
    while (offset < first.size) {
      if (Date.now() > deadline) throw new Error('Scan time limit reached.');
      const n = fs.readSync(fd, block, 0, Math.min(block.length, first.size - offset), offset);
      if (!n) throw new Error('File changed while reading.');
      const bytes = block.subarray(0, n);
      if (bytes.includes(0)) throw new Error('Refusing to read binary file.');
      digest?.update(bytes);
      offset += n;
      let start = 0,
        end;
      while ((end = bytes.indexOf(10, start)) !== -1) {
        if (emit(bytes.subarray(start, end))) return;
        start = end + 1;
      }
      if (start < n) append(seek(bytes.subarray(start)));
    }
    if (emit(Buffer.alloc(0), true)) return;
    if (skip) throw new Error('start_byte requires an existing line.');
    const last = fs.fstatSync(fd);
    if (first.size !== last.size || first.mtimeMs !== last.mtimeMs) throw new Error('File changed while reading.');
    return { totalLines: number, fileBytes: first.size, sha256: digest?.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

export function utf8Prefix(str, maxBytes) {
  const bytes = Buffer.from(str);
  if (bytes.length <= maxBytes) return str;
  let end = Math.max(0, maxBytes);
  while (end && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}
