import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-template-parameter-mismatch", () => {
  test("bloo-classify-template-parameter-mismatch", () => {
    expect(classifyFailure(503, "invalid_template_parameters")).toBe("invalid");
    expect(classifyFailure(503, "template_parameter_mismatch")).toBe("invalid");
    expect(classifyFailure(503, "invalid-template-parameters")).toBe("invalid");
    expect(classifyFailure(503, "INVALID_TEMPLATE_PARAMETERS")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
