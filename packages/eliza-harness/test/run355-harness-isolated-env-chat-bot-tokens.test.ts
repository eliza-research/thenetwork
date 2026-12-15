import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-chat-bot-tokens", () => {
  test("harness-isolated-env-chat-bot-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SLACK_BOT_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
