import { describe, expect, test } from "vitest";
import { checkMessage, hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-flattery-youre-wonderful", () => {
  test("sim-judge-flattery-youre-wonderful", () => {
    expect(checkMessage("Youre wonderful.").pass).toBe(false); expect(checkMessage("You’re wonderful.").pass).toBe(false); expect(checkMessage("You are fantastic.").pass).toBe(false); expect(checkMessage("You are so wonderful.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Fantastic coffee Saturday.").pass).toBe(true);
  });
});
