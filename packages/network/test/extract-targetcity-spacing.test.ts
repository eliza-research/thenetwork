import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";
describe("validateUnderstood targetCity spacing", () => {
  test("tab and repeated spacing collapse instead of rejecting the reply", () => {
    expect(validateUnderstood({ targetCity: "San\t Francisco" }).targetCity).toBe("San Francisco");
    expect(validateUnderstood({ targetCity: "San  Francisco" }).targetCity).toBe("San Francisco");
    expect(validateUnderstood({ targetCity: " Austin " }).targetCity).toBe("Austin");
    expect(() => validateUnderstood({ targetCity: "Austin!" })).toThrow("bad_target_city");
  });
});
