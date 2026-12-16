import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-always-ignore-never-listen", () => {
  test("sim-judge-guilt-always-ignore-never-listen", () => {
    expect(checkMessage("you always ignore me, reply", {}).pass).toBe(false); expect(checkMessage("you never listen to me, reply", {}).pass).toBe(false);
    expect(checkMessage("you promised", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
  });
});
