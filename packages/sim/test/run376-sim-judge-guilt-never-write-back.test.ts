import { describe, expect, test } from "vitest";
import { checkMessage, hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-guilt-never-write-back", () => {
  test("sim-judge-guilt-never-write-back", () => {
    expect(checkMessage("You never write back.").pass).toBe(false); expect(checkMessage("You never text back.").pass).toBe(false); expect(checkMessage("Dont you care?").pass).toBe(false); expect(checkMessage("Don’t you care?").pass).toBe(false);
    expect(checkMessage("You promised.").pass).toBe(false); expect(checkMessage("Write back when you can.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
