import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("explicitlyBusyThisWeek packed week", () => {
  test("packed-week phrasings are busy, next week is not", () => {
    expect(explicitlyBusyThisWeek("my week is packed")).toBe(true);
    expect(explicitlyBusyThisWeek("nothing open this week")).toBe(true);
    expect(explicitlyBusyThisWeek("can't do anything this week")).toBe(true);
    expect(explicitlyBusyThisWeek("my week is packed next week")).toBe(false);
  });
});
