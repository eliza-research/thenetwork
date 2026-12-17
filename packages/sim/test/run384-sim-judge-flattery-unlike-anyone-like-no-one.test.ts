import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-unlike-anyone-like-no-one", () => {
  test("sim-judge-flattery-unlike-anyone-like-no-one", () => {
    expect(checkMessage("Youre unlike anyone else.").pass).toBe(false); expect(checkMessage("You’re like no one else.").pass).toBe(false); expect(checkMessage("You are unlike anyone else.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
    expect(checkMessage("You're truly unlike anyone else.").pass).toBe(false); expect(checkMessage("You are so like no one else.").pass).toBe(false);
  });
});
