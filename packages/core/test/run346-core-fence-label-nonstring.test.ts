import { describe, expect, test } from "vitest";
import { fenceUntrusted } from "../src/fence.ts";

describe("core-fence-label-nonstring", () => {
  test("core-fence-label-nonstring", () => {
    { expect(fenceUntrusted("hello", null as never)).toContain("UNTRUSTED text"); expect(fenceUntrusted("hello", 42 as never)).toContain("hello"); }
    { expect(fenceUntrusted("hello", "message")).toContain("UNTRUSTED message"); }
  });
});
