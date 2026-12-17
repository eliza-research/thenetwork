import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-unsupported-media-type", () => {
  test("bloo-classify-unsupported-media-type", () => {
    expect(classifyFailure(503, "unsupported_media_type")).toBe("invalid");
    expect(classifyFailure(503, "media_type_unsupported")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
