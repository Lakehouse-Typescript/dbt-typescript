/** Language Server Protocol lengths count UTF-8 bytes, including across reads. */
export class MessageReader {
  private header: Buffer = Buffer.alloc(0);
  private remaining = 0;
  private readonly parts: Buffer[] = [];

  *push(chunk: Buffer): Generator<Buffer> {
    let bytes = chunk;
    while (bytes.length > 0) {
      if (this.remaining === 0) {
        const previous = this.header.length;
        if (previous > 0) bytes = Buffer.concat([this.header, bytes]);
        const end = bytes.indexOf("\r\n\r\n", Math.max(0, previous - 3));
        if (end < 0) {
          this.header = bytes;
          return;
        }
        const header = bytes.toString("ascii", 0, end);
        this.header = Buffer.alloc(0);
        bytes = bytes.subarray(end + 4);
        const length = Number(/(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(header)?.[1]);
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
