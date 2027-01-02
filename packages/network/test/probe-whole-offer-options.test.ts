import { describe, expect, test } from "vitest";
import { parseProbeReply } from "../src/classify.ts";

const opts = [
  { key: "a", start: Date.UTC(2026, 9, 10, 23), end: Date.UTC(2026, 9, 11, 1), label: "Saturday 7pm" },
  { key: "b", start: Date.UTC(2026, 9, 11, 23), end: Date.UTC(2026, 9, 12, 1), label: "Sunday 7pm" },
];

describe("whole-offer rejection spelled with options/slots", () => {
  test.each([
    "those options don't work for me",
    "these slots don't work",
    "both options don't work",
    "all options don't work",
    "yes, but those options don't work for me",
    "none of the options work",
    "none of the days work",
    "none of the days work for me",
    "none of the dates work",
    "none of the dates work for me",
    "those times don't work",
    "both times don't work",
    "both dates don't work",
    "both dates are bad",
    "both of those dates don't work",
    "all dates don't work",
    "all the dates don't work",
    "yes, but both dates don't work",
  ])("reads %j as yes-but-none-of-those, refusing every offered key", reply => {
    const parsed = parseProbeReply(reply, opts);
    expect(parsed.keys, reply).toEqual([]);
    expect(parsed.refusedKeys, reply).toEqual(["a", "b"]);
  });

  test("a positive options reply still picks", () => {
    expect(parseProbeReply("both options work", opts).keys).toEqual(["a", "b"]);
    expect(parseProbeReply("both dates work", opts).keys).toEqual(["a", "b"]);
    expect(parseProbeReply("both dates are good", opts).keys).toEqual(["a", "b"]);
    const pick = parseProbeReply("Saturday doesn't work, Sunday does", opts);
    expect(pick.answer).toBe("yes");
    expect(pick.keys).toEqual(["b"]);
  });
});
