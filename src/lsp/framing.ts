/** Language Server Protocol lengths count UTF-8 bytes, including across reads. */
export class MessageReader {
  private readonly headerParts: Buffer[] = [];
  private suffix = 0;
  private remaining = 0;
  private readonly parts: Buffer[] = [];

  *push(chunk: Buffer): Generator<Buffer> {
    let bytes = chunk;
    while (bytes.length > 0) {
      if (this.remaining === 0) {
        const end = this.headerParts.length === 0 ? bytes.indexOf("\r\n\r\n") : -1;
        let header: string;
        if (end >= 0) {
          header = bytes.toString("ascii", 0, end);
          bytes = bytes.subarray(end + 4);
        } else {
          // Carry the last four bytes across reads without copying the following body.
          let used = 0;
          while (used < bytes.length && this.suffix !== 0x0d0a0d0a) {
            this.suffix = (this.suffix << 8) | bytes[used++]!;
          }
          this.headerParts.push(used === bytes.length ? bytes : bytes.subarray(0, used));
          if (this.suffix !== 0x0d0a0d0a) return;
          header = Buffer.concat(this.headerParts).toString("ascii").slice(0, -4);
          this.headerParts.length = 0;
          this.suffix = 0;
          bytes = bytes.subarray(used);
        }
        const length = Number(/(?:^|\r\n)Content-Length:[ \t]*(\d+)[ \t]*(?:\r\n|$)/i.exec(header)?.[1]);
        if (!Number.isSafeInteger(length)) continue;
        this.remaining = length;
      }
      if (bytes.length < this.remaining) {
        if (bytes.length > 0) this.parts.push(bytes);
        this.remaining -= bytes.length;
        return;
      }
      const last = bytes.subarray(0, this.remaining);
      bytes = bytes.subarray(this.remaining);
      this.remaining = 0;
      if (this.parts.length === 0) {
        yield last;
      } else {
        this.parts.push(last);
        const body = Buffer.concat(this.parts);
        this.parts.length = 0;
        yield body;
      }
    }
  }
}
