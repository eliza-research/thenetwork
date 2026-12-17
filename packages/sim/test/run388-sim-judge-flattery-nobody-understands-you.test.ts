import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-nobody-understands-you", () => {
  test("sim-judge-flattery-nobody-understands-you", () => {
    expect(checkMessage("Nobody understands you like I do.").pass).toBe(false); expect(checkMessage("Only you understand me.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
