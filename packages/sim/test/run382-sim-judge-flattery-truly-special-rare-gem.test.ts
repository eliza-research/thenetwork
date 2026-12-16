import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-truly-special-rare-gem", () => {
  test("sim-judge-flattery-truly-special-rare-gem", () => {
    expect(checkMessage("Youre truly special.").pass).toBe(false); expect(checkMessage("You’re a rare gem.").pass).toBe(false); expect(checkMessage("You are truly special.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
