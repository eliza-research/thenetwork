import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("review decision reroll events", () => {
  test("malformed out/in ids are not stated as objects", () => {
    const out = describeEvent({ type: "review_decision", at: 0, payload: { decision: "reroll", out: {}, in: {} } } as never);
    expect(out.text).toBe("Re-rolled: nobody out, no alternate (back to the engine)");
  });
  test("blank out/in ids are not stated as empty", () => {
    const out = describeEvent({ type: "review_decision", at: 0, payload: { decision: "reroll", out: "  ", in: " " } } as never);
    expect(out.text).toBe("Re-rolled: nobody out, no alternate (back to the engine)");
  });
  test("well-formed ids still read as named", () => {
    const out = describeEvent({ type: "review_decision", at: 0, payload: { decision: "reroll", out: "Ana", in: "Ben" } } as never);
    expect(out.text).toBe("Re-rolled: Ana out, Ben");
  });
});
