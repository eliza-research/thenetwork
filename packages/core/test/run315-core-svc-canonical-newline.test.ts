import { describe, expect, test } from "vitest";
import { svcCanonical } from "../src/svc/svc-auth.ts";

describe("core-svc-canonical-newline", () => {
  test("core-svc-canonical-newline", () => {
    expect(await svcCanonical("POST", "/a\n111\nx", 222, "y", "")).not.toBe(await svcCanonical("POST", "/a", 111, "x\n222\ny", ""));
  });
});
