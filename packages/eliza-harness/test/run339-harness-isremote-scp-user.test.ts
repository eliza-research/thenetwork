import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isremote-scp-user", () => {
  test("harness-isremote-scp-user", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("(?:[^\\s/@:]+@)?(?:\\[[^\\]]+\\]|[^\\s/@:]{2,}):\\S");
    expect(source).toContain("isRemoteUrl");
    expect(source).toContain("isRemoteUrl");
  });
});
