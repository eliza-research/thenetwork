import { describe, expect, test } from "vitest";
import { datingOptions } from "../src/packs/dating/options.ts";

describe("dating-options-null-override", () => {
  test("dating-options-null-override", () => {
    expect(() => datingOptions({ trust: null } as never)).not.toThrow();
    expect(datingOptions({ trust: null } as never).trust).toEqual(datingOptions().trust);
    expect(datingOptions().trust).toBeDefined();
  });
});
