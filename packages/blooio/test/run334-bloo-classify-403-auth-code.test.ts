import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-403-auth-code", () => {
  test("bloo-classify-403-auth-code", () => {
    expect(classifyFailure(403, "invalid_api_key")).toBe("auth"); expect(classifyFailure(403, "unauthorized")).toBe("auth");
    expect(classifyFailure(403, "safety_reply_only")).toBe("blocked"); expect(classifyFailure(403, undefined)).toBe("blocked"); expect(classifyFailure(401, undefined)).toBe("auth");
  });
});
