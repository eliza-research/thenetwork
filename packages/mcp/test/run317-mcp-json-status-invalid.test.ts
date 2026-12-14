import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("mcp-json-status-invalid", () => {
  test("mcp-json-status-invalid", () => {
    expect(json(99, {}).status).toBe(500);
    expect(json(200.5, {}).status).toBe(500);
    expect(json(201, {}).status).toBe(201);
  });
});
