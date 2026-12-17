import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-duplicate-idempotency-conflict", () => {
  test("bloo-classify-duplicate-idempotency-conflict", () => {
    expect(classifyFailure(503, "duplicate_message")).toBe("invalid");
    expect(classifyFailure(503, "idempotency_conflict")).toBe("invalid");
    expect(classifyFailure(503, "duplicate-message")).toBe("invalid");
    expect(classifyFailure(503, "DUPLICATE_MESSAGE")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
