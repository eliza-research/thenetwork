import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-git-config-env-leak", () => {
  test("harness-git-config-env-leak", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); for (const key of ["GIT_CONFIG_", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EXTERNAL_DIFF"]) expect(source).toContain(key);
    expect(source).toContain("spawnSync(command, args");
  });
});
