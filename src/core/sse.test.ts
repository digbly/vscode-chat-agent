import { describe, expect, it } from "vitest";

import { SseParser } from "./sse";

describe("SseParser", () => {
  it("parses frames split across arbitrary chunk boundaries", () => {
    const parser = new SseParser();
    const frames = [
      ...parser.push('data: {"a":'),
      ...parser.push('1}\n\ndata: {"b":2}\n\n'),
      ...parser.end(),
    ];
    expect(frames).toEqual([{ data: '{"a":1}' }, { data: '{"b":2}' }]);
  });

  it("handles CRLF, CR, multi-line data, comments and extra fields", () => {
    const parser = new SseParser();
    const frames = [
      ...parser.push(": ping\r\n\r\nevent: message\r\ndata: line1\r\ndata: line2\r\nid: 7\r\nretry: 100\r\n\r\n"),
      ...parser.push("data: last\r"),
      ...parser.end(),
    ];
    expect(frames).toEqual([
      { event: "message", data: "line1\nline2" },
      { data: "last" },
    ]);
  });

  it("handles a CRLF split across chunks", () => {
    const parser = new SseParser();
    const frames = [...parser.push("data: one\r"), ...parser.push("\ndata: two\r\n\r\n"), ...parser.end()];
    // The two data lines belong to one frame; the split CRLF did not create a
    // false blank line between them.
    expect(frames).toEqual([{ data: "one\ntwo" }]);
  });

  it("keeps the [DONE] sentinel as data", () => {
    const parser = new SseParser();
    const frames = [...parser.push("data: [DONE]\n\n"), ...parser.end()];
    expect(frames).toEqual([{ data: "[DONE]" }]);
  });

  it("flushes an unterminated final frame and ignores empty chunks", () => {
    const parser = new SseParser();
    expect(parser.push("")).toEqual([]);
    const frames = [...parser.push('data: {"x":1}'), ...parser.end()];
    expect(frames).toEqual([{ data: '{"x":1}' }]);
    expect(parser.end()).toEqual([]);
  });

  it("preserves data values starting with a colon or spaces", () => {
    const parser = new SseParser();
    const frames = [...parser.push("data:  two spaces\ndata::colon\ndata:\n\n"), ...parser.end()];
    expect(frames).toEqual([{ data: " two spaces\n:colon\n" }]);
  });
});
