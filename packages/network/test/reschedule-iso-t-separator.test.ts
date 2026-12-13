import { describe, expect, it } from "vitest";
import { parseRescheduleCommand } from "../src/rescheduling.ts";

describe("parseRescheduleCommand ISO T separator", () => {
  it("reads the T form like the space form", () => {
    const t = parseRescheduleCommand("RESCHEDULE 2026-10-08T19:00 TO 2026-10-09T19:00");
    const space = parseRescheduleCommand("RESCHEDULE 2026-10-08 19:00 TO 2026-10-09 19:00");
    expect(t).toEqual(space);
    expect(t?.kind).toBe("request");
  });
  it("controls: other separators still ask for the format", () => {
    expect(parseRescheduleCommand("RESCHEDULE 2026-10-08X19:00 TO 2026-10-09 19:00")).toEqual({ kind: "format" });
  });
});
