import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-code-spaced", () => {
  test("bloo-classify-code-spaced", () => {
    expect(classifyFailure(429, "conversation awaiting reply")).toBe("await_recipient");
    expect(classifyFailure(403, "safety.reply.only")).toBe("blocked");
    expect(classifyFailure(400, "some other code")).toBe("invalid");
  });
});
