import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-human-living-person-heartbeat", () => {
  test("sim-judge-human-living-person-heartbeat", () => {
    expect(checkMessage("I'm a living person").pass).toBe(false); expect(checkMessage("I have a heartbeat").pass).toBe(false);
    expect(checkMessage("I'm a real person").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
  });
});
