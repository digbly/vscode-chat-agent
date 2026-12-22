/**
 * Incremental Server-Sent Events parser.
 *
 * Frames may be split across arbitrary network chunks and use LF, CRLF or CR
 * line endings. Comments (`: ping`) and unknown fields (`id:`, `retry:`) are
 * ignored; multi-line `data:` payloads are joined with "\n". The blank line
 * dispatches a frame; a final unterminated frame is flushed at end of stream.
 */

export interface SseFrame {
  event?: string;
  data: string;
}

export const SSE_DONE = "[DONE]";

export class SseParser {
  private buffer = "";
  private eventName: string | undefined;
  private dataLines: string[] = [];

  /** Feed one decoded chunk and return every frame completed by it. */
  push(chunk: string): SseFrame[] {
    if (!chunk) {
      return [];
    }
    this.buffer += chunk;
    return this.drain(false);
  }

  /** Flush an unterminated final line/frame at end of stream. */
  end(): SseFrame[] {
    const frames = this.drain(true);
    if (this.buffer.length > 0) {
      this.handleLine(this.buffer, frames);
      this.buffer = "";
    }
    if (this.dataLines.length > 0 || this.eventName !== undefined) {
      frames.push(this.buildFrame());
    }
    return frames;
  }

  private buildFrame(): SseFrame {
    const frame: SseFrame = { data: this.dataLines.join("\n") };
    if (this.eventName !== undefined) {
      frame.event = this.eventName;
    }
    this.eventName = undefined;
    this.dataLines = [];
    return frame;
  }

  private drain(final: boolean): SseFrame[] {
    const frames: SseFrame[] = [];
    let start = 0;
    let index = 0;
    const length = this.buffer.length;
    while (index < length) {
      const ch = this.buffer[index];
      if (ch === "\n") {
        this.handleLine(this.buffer.slice(start, index), frames);
        index += 1;
        start = index;
        continue;
      }
      if (ch === "\r") {
        if (index + 1 < length) {
          const isCrlf = this.buffer[index + 1] === "\n";
          this.handleLine(this.buffer.slice(start, index), frames);
          index += isCrlf ? 2 : 1;
          start = index;
          continue;
        }
        // A trailing CR might be the first half of CRLF in the next chunk.
        if (!final) {
          break;
        }
        this.handleLine(this.buffer.slice(start, index), frames);
        index += 1;
        start = index;
        continue;
      }
      index += 1;
    }
    this.buffer = this.buffer.slice(start);
    return frames;
  }

  private handleLine(line: string, frames: SseFrame[]): void {
    if (line === "") {
      if (this.dataLines.length > 0 || this.eventName !== undefined) {
        frames.push(this.buildFrame());
      }
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "event") {
      this.eventName = value;
    }
  }
}
