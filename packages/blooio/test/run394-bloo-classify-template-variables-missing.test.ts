import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-classify-template-variables-missing", () => {
  test("bloo-classify-template-variables-missing", () => {
    expect(classifyFailure(503, "template_variables_missing")).toBe("invalid");
    expect(classifyFailure(503, "template_parameter_mismatch")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
