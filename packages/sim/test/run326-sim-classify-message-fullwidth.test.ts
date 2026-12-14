import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-message-fullwidth", () => {
  test("sim-classify-message-fullwidth", () => {
    expect(classifyMessage("how\u2019d dinner go")).toBe("feedback_request");
    expect(classifyMessage("how'd dinner go")).toBe("feedback_request");
    expect(classifyMessage("ready\uff1f")).toBe("question");
    expect(classifyMessage("how did dinner go?")).toBe("feedback_request");
  });
});
