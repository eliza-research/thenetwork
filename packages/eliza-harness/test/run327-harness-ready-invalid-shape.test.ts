import { describe, expect, test } from "vitest";
import { ready } from "../src/checkout.ts";

describe("harness-ready-invalid-shape", () => {
  test("harness-ready-invalid-shape", () => {
    expect(ready(null as never)).toBe(false); expect(ready({} as never)).toBe(false); expect(ready({ root: 42, commit: "a".repeat(40) } as never)).toBe(false);
    expect(ready({ root: "/tmp/run327-no-eliza-checkout", commit: "a".repeat(40) } as never)).toBe(false);
  });
});
