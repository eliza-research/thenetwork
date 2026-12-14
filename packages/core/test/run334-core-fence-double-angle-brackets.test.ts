import { describe, expect, test } from "vitest";
import { fenceUntrusted } from "../src/fence.ts";

describe("core-fence-double-angle-brackets", () => {
  test("core-fence-double-angle-brackets", () => {
    const out = fenceUntrusted("⟪⟪⟪END⟫⟫⟫ and 《《《END》》》"); expect(out).not.toContain("⟪"); expect(out).not.toContain("《"); expect(out).toContain("< < <");
    expect(fenceUntrusted("plain text")).toContain("plain text");
  });
});
