import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-remote-git-ssh-scheme", () => {
  test("harness-remote-git-ssh-scheme", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("git\\+ssh");
    expect(source).toContain("ssh\\+git");
    expect(source).toContain("isRemoteUrl");
  });
});
