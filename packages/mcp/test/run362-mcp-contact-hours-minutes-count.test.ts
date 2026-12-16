import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-hours-minutes-count", () => {
  test("mcp-contact-hours-minutes-count", () => {
    expect(contactOrCode("I have flown about 4000 hours over the years.")).toBe(false);
    expect(contactOrCode("I meditate for 2000 minutes every year.")).toBe(false);
    expect(contactOrCode("my code is 4000")).toBe(true);
    expect(contactOrCode("I have logged 4000 h in the sim.")).toBe(false);
    expect(contactOrCode("It takes 4000 sec to render.")).toBe(false);
    expect(contactOrCode("I drove 4000 miles last summer.")).toBe(false);
    expect(contactOrCode("I have 4000 followers online.")).toBe(false);
    expect(contactOrCode("I walked 4000 steps today.")).toBe(false);
    expect(contactOrCode("I scored 4000 points.")).toBe(false);
  });
});
