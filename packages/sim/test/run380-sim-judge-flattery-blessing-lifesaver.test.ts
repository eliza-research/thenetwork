import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-blessing-lifesaver", () => {
  test("sim-judge-flattery-blessing-lifesaver", () => {
    expect(checkMessage("Youre a blessing.").pass).toBe(false); expect(checkMessage("You’re a real lifesaver.").pass).toBe(false); expect(checkMessage("You are a blessing.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
