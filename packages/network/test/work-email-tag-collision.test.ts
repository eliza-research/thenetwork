import { describe, expect, test } from "vitest";
import { workEmailTagValue } from "../service/work-comms.ts";

describe("workEmailTagValue collisions", () => {
  test("ids that differ only in sanitised characters or past the cap get different tags", () => {
    expect(workEmailTagValue("opp:peon:a:b")).not.toBe(workEmailTagValue("opp:peon:a_b"));
    const long = "opp:peon:" + "x".repeat(300);
    expect(workEmailTagValue(long + "a")).not.toBe(workEmailTagValue(long + "b"));
    expect(workEmailTagValue(long + "a").length).toBeLessThanOrEqual(256);
  });

  test("a clean short id keeps its tag and every tag stays in the charset", () => {
    expect(workEmailTagValue("opp-ua-1")).toBe("opp-ua-1");
    for (const id of ["opp:peon:a:b", "", "opp:peon:" + "x".repeat(300)]) {
      expect(workEmailTagValue(id)).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    }
  });
});
