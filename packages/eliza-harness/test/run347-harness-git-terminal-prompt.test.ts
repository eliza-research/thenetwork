import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-git-terminal-prompt", () => {
  test("harness-git-terminal-prompt", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("GIT_TERMINAL_PROMPT");
    expect(source).toContain("GIT_SSH_COMMAND");
    expect(source).toContain("BatchMode=yes");
    expect(source).toContain("runCommand");
  });
});
