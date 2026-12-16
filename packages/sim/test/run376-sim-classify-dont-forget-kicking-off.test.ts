import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-dont-forget-kicking-off", () => {
  test("sim-classify-dont-forget-kicking-off", () => {
    expect(classifyMessage("dont forget, coffee at noon")).toBe("reminder"); expect(classifyMessage("don’t forget, coffee at noon")).toBe("reminder"); expect(classifyMessage("kicking off soon, coffee at noon")).toBe("reminder");
    expect(classifyMessage("see you Saturday")).toBe("reminder"); expect(classifyMessage("forget the umbrella, coffee is at noon")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("don't forget, want to meet Saturday?")).toBe("proposal"); expect(classifyMessage("the project is kicking off soon")).toBe("info");
  });
});
