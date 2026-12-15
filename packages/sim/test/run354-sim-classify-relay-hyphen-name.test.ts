import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-relay-hyphen-name", () => {
  test("sim-classify-relay-hyphen-name", () => {
    { expect(classifyMessage("From Mary-Jane: see you there")).toBe("relay"); expect(classifyMessage("From Anne Marie: hi")).toBe("relay"); }
    { expect(classifyMessage("From Maya: see you there")).toBe("relay"); expect(classifyMessage("Want to meet for coffee?")).toBe("proposal"); }
  });
});
