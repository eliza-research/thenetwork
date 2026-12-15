import { describe, expect, test } from "vitest";
import { verifyTag } from "../src/packs/friendship/info.ts";

describe("eng-verify-tag-padded", () => {
  test("eng-verify-tag-padded", () => {
    expect(verifyTag(" Passed " as never)).toBe("pass");
    expect(verifyTag("FAILED" as never)).toBe("fail");
    expect(verifyTag("pending")).toBe("pending");
  });
});
