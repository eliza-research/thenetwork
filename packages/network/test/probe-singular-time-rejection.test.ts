import { describe, expect, test } from "vitest";
import { parseProbeReply } from "../src/classify.ts";

const opts = [
  { key: "a", start: Date.UTC(2026, 9, 10, 23), end: Date.UTC(2026, 9, 11, 1), label: "Saturday 7pm" },
  { key: "b", start: Date.UTC(2026, 9, 11, 23), end: Date.UTC(2026, 9, 12, 1), label: "Sunday 7pm" },
];

describe("singular-time rejection is a clarification, not a whole-offer refusal", () => {
  test.each([
    "that time doesn't work",
    "that time doesn't work for me",
    "this time doesn't work",
    "the time doesn't work",
    "that time does not work",
    "that time didn't work",
    "that time won't work",
    "that time can't work",
  ])("reads %j as unclear, asking which time", reply => {
    const parsed = parseProbeReply(reply, opts);
    expect(parsed.answer).toBe("unclear");
    expect(parsed.why).toBe("slot");
    expect(parsed.keys).toEqual([]);
  });

  test("the 'is no good' sibling already asks again", () => {
    const parsed = parseProbeReply("that time is no good", opts);
    expect(parsed.answer).toBe("unclear");
    expect(parsed.why).toBe("slot");
  });

  test("a pick after the singular refusal still books it", () => {
    const parsed = parseProbeReply("that time doesn't work, but Saturday does", opts);
    expect(parsed.answer).toBe("yes");
    expect(parsed.keys).toEqual(["a"]);
  });

  test("a named day still refuses just that day", () => {
    const parsed = parseProbeReply("Saturday doesn't work, Sunday does", opts);
    expect(parsed.answer).toBe("yes");
    expect(parsed.keys).toEqual(["b"]);
  });

  test("a bare refusal still refuses the offer", () => {
    expect(parseProbeReply("no", opts).answer).toBe("no");
    expect(parseProbeReply("I can't make it", opts).answer).toBe("no");
    expect(parseProbeReply("not this time", opts).answer).toBe("no");
  });
});
