import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-template-locale-unsupported", () => {
  test("bloo-classify-template-locale-unsupported", () => {
    expect(classifyFailure(503, "template_language_unsupported")).toBe("invalid");
    expect(classifyFailure(503, "locale_not_supported")).toBe("invalid");
    expect(classifyFailure(503, "template-language-unsupported")).toBe("invalid");
    expect(classifyFailure(503, "TEMPLATE_LANGUAGE_UNSUPPORTED")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
