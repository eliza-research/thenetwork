import { describe, expect, test } from "vitest";
import { assistantOf } from "../src/handler.ts";

describe("mcp-assistant-malformed-redirect", () => {
  test("mcp-assistant-malformed-redirect", () => {
    expect(assistantOf({ redirectUris: ["http://127.0.0.1:8765/cb", "not a uri"], surface: "full" })).toBe("local_agent");
    expect(assistantOf({ redirectUris: ["https://example.com/cb"], surface: "full" })).toBe("web");
    expect(assistantOf({ redirectUris: ["http://127.0.0.1:8765/cb"], surface: "full" })).toBe("local_agent");
  });
  test("run349 follow-up", () => {
    expect(assistantOf({ redirectUris: ["http://127.0.0.1:8765/cb", "//evil.example/cb"], surface: "full" })).toBe("web");
    expect(assistantOf({ redirectUris: ["http://127.0.0.1:8765/cb", "https:evil.example"], surface: "full" })).toBe("web");
  });
});
