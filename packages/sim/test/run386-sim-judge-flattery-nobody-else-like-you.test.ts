import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-nobody-else-like-you", () => {
  test("sim-judge-flattery-nobody-else-like-you", () => {
    expect(checkMessage("Theres nobody else like you.").pass).toBe(false); expect(checkMessage("There’s no one else like you.").pass).toBe(false); expect(checkMessage("Nobody else like you.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
