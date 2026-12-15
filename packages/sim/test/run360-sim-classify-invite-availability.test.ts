import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-invite-availability", () => {
  test("sim-classify-invite-availability", () => {
    { expect(classifyMessage("you are invited to dinner")).toBe("proposal"); expect(classifyMessage("please rsvp by Friday")).toBe("proposal"); expect(classifyMessage("save the date for Saturday")).toBe("reminder"); expect(classifyMessage("what is your availability this week?")).toBe("scheduling"); expect(classifyMessage("rate your evening with the group")).toBe("feedback_request"); }
    { expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the park is nice")).toBe("info"); }
  });
});
