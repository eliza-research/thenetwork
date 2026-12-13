import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify plans anything-happening", () => {
  test("anything happening on a named day is a plans request", () => {
    expect(classify("anything happening this Friday?").kind).toBe("plans_request");
    expect(classify("anything happening next weekend?").kind).toBe("plans_request");
    expect(classify("anything going on this weekend?").kind).toBe("plans_request");
    expect(classify("anything happening with your sister these days?").kind).not.toBe("plans_request");
  });
});
