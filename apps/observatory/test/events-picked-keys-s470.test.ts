import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (picked: unknown) => ({
  type: "probe_answer", at: 0, actor_type: "member", actor_id: "m1",
  payload: { memberId: "m1", yes: true, picked },
}) as never;

describe("probe picked keys", () => {
  test("a repeated or blank picked key is stated once, never as an empty pick", () => {
    expect(describeEvent(row(["a", "a", ""])).text).toContain("picked a");
    expect(describeEvent(row(["a", "a", ""])).text).not.toContain("a, a");
    expect(describeEvent(row(["a", "b", "a"])).detail?.picked).toBe("a, b");
  });
  test("well-formed picks still read as before", () => {
    expect(describeEvent(row(["a", "c"])).detail?.picked).toBe("a, c");
    expect(describeEvent(row([])).text).toContain("picked none");
  });
});
