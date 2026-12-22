import { StringDecoder } from 'node:string_decoder';

// Cursors count bytes after redaction. Retain only a bounded tail, including
// when a single child writes an unbounded stream without newline delimiters.
export class OutputTail {
  constructor(capacity, secrets) {
    this.ring = Buffer.alloc(capacity);
    this.bytes = 0;
    this.decoder = new StringDecoder('utf8');
    this.literals = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
    this.pending = '';
    this.maskingToken = false;
  }

  write(chunk) {
    this.consume(this.decoder.write(chunk));
  }

  end() {
    this.consume(this.decoder.end(), true);
    this.pending = '';
    this.literals = [];
  }

  consume(decoded, final = false) {
    let text = this.pending + decoded;
    this.pending = '';
    if (this.maskingToken) {
      text = text.replace(/^[A-Za-z0-9+/=_-]+/, '');
      if (!text) return;
      this.maskingToken = false;
    }
    // Withhold a possible secret prefix until the next chunk resolves it.
    // Redact before truncation so chunk and ring boundaries cannot leak keys.
    for (const s of this.literals) text = text.replaceAll(s, '***');
    for (const s of final ? [] : [...this.literals, 'stk_', 'whsec_']) {
      for (let n = Math.min(s.length - 1, text.length); n > this.pending.length; n--) {
        if (text.endsWith(s.slice(0, n))) {
          this.pending = s.slice(0, n);
          break;
        }
      }
    }
    const safe = text
      .slice(0, text.length - this.pending.length)
      .replace(/(?:stk_|whsec_)[A-Za-z0-9+/=_-]*/g, (token, start, whole) => {
        if (start + token.length === whole.length) this.maskingToken = true;
        return '***';
      });
    const bytes = Buffer.from(safe);
    const size = this.ring.length;
    this.bytes += bytes.length;
    const kept = bytes.subarray(-size);
    const offset = (this.bytes - kept.length) % size;
    const copied = kept.copy(this.ring, offset);
    if (copied < kept.length) kept.copy(this.ring, 0, copied);
  }

  read({ cursor = 0, max_bytes = 32768, tail_bytes } = {}) {
    const size = this.ring.length;
    if (cursor > this.bytes) throw new Error('cursor exceeds available output.');
    const requested = tail_bytes == null ? cursor : Math.max(0, this.bytes - tail_bytes);
    let start = Math.max(requested, this.bytes - size);
    // Do not split UTF-8 characters in the middle of a page.
    const continuation = (pos) => (this.ring[pos % size] & 0xc0) === 0x80;
    while (start < this.bytes && continuation(start)) start++;
    let end = Math.min(this.bytes, start + (tail_bytes ?? max_bytes));
    while (end > start && end < this.bytes && continuation(end)) end--;
    const buf = Buffer.alloc(end - start);
    const offset = start % size;
    const copied = this.ring.copy(buf, 0, offset);
    if (copied < buf.length) this.ring.copy(buf, copied);
    return {
      text: buf.toString('utf8'),
      cursor: start,
      next_cursor: end,
      total_bytes: this.bytes,
      truncated: requested < start || this.bytes > size,
      dropped_bytes: start - requested,
      has_more: end < this.bytes,
    };
  }
}
