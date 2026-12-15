import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-speech-media-keys", () => {
  test("harness-isolated-env-speech-media-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ELEVENLABS_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
