import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-national-treasure-true-gem", () => {
  test("sim-judge-flattery-national-treasure-true-gem", () => {
    expect(checkMessage("You are a national treasure.").pass).toBe(false); expect(checkMessage("You are a true gem.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
