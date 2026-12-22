import { describe, expect, it } from "vitest";

import {
  MAX_IDENTICAL_TOOL_CALLS,
  RepeatTracker,
  callSignature,
  canonicalArguments,
  isRepeatedTextLoop,
  reminderFor,
} from "./repeatGuard";

describe("repeat guard", () => {
  it("canonicalizes JSON arguments regardless of key order and whitespace", () => {
    expect(callSignature("read", '{"b":2, "a":1}')).toBe(callSignature("read", '{"a":1,"b":2}'));
    expect(callSignature("read", "")).toBe(callSignature("read", "{}"));
    expect(callSignature("read", '{"a":1}')).not.toBe(callSignature("read", '{"a":2}'));
    expect(callSignature("read", '{"a":1}')).not.toBe(callSignature("write", '{"a":1}'));
    expect(callSignature("read", "not-json")).toBe("read\u0000not-json");
    expect(canonicalArguments('{"b":1,"a":2}')).toBe('{"a":2,"b":1}');
  });

  it("tracks identical runs and resets on a different call", () => {
    const tracker = new RepeatTracker();
    expect(tracker.record("read", '{"a":1}').count).toBe(1);
    expect(tracker.record("read", '{"a": 1}').count).toBe(2);
    expect(tracker.record("read", '{"a":1}').count).toBe(3);
    expect(tracker.record("glob", '{"p":"*"}').count).toBe(1);
    tracker.reset();
    expect(tracker.record("read", '{"a":1}').count).toBe(1);
    expect(tracker.count).toBe(1);
    expect(MAX_IDENTICAL_TOOL_CALLS).toBe(10);
  });

  it("produces reminders at 3, 5 and 8", () => {
    expect(reminderFor("read", "{}", 2)).toBeNull();
    const gentle = reminderFor("read", "{}", 3)!;
    expect(gentle.tool).toBe("read");
    expect(gentle.count).toBe(3);
    expect(gentle.text).toMatch(/repeating the exact same tool call/);
    const detailed = reminderFor("read", '{"path":"a"}', 5)!;
    expect(detailed.text).toContain("tool: read");
    expect(detailed.text).toContain("consecutive_calls: 5");
    expect(detailed.text).toContain('{"path":"a"}');
    expect(reminderFor("read", "{}", 8)).not.toBeNull();
    expect(reminderFor("read", "{}", 4)).toBeNull();
  });

  it("detects a repeated text block of 1-8 lines and 24+ chars", () => {
    expect(isRepeatedTextLoop("short\nshort\nshort")).toBe(false); // under 24 chars
    const line = "This line is long enough to count.";
    expect(isRepeatedTextLoop(`${line}\n${line}\n${line}`)).toBe(true);
    expect(isRepeatedTextLoop(`${line}\n\n${line}\n\n${line}\n`)).toBe(true);
    expect(isRepeatedTextLoop(`${line}\n${line}\nother`)).toBe(false);
    const block = "first aspect of the block\nsecond aspect of the block";
    expect(isRepeatedTextLoop(`${block}\n\n${block}\n\n${block}`)).toBe(true);
    const nineLines = Array.from({ length: 9 }, (_, index) => `line number ${index} has enough chars`).join("\n");
    expect(isRepeatedTextLoop(`${nineLines}\n${nineLines}\n${nineLines}`)).toBe(false);
    // A normal single answer is not a loop.
    expect(isRepeatedTextLoop("Here is a normal answer that is long enough but appears only once.")).toBe(false);
  });
});
