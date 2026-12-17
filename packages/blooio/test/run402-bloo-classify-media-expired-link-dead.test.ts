import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-media-expired-link-dead", () => {
  test("bloo-classify-media-expired-link-dead", () => {
    expect(classifyFailure(503, "media_url_expired")).toBe("invalid");
    expect(classifyFailure(503, "attachment_link_dead")).toBe("invalid");
    expect(classifyFailure(503, "media-url-expired")).toBe("invalid");
    expect(classifyFailure(503, "MEDIA_URL_EXPIRED")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
