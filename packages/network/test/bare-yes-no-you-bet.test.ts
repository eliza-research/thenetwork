import { describe, expect, it } from "vitest";
import { bareYesNoAnswer, consentOf } from "../src/classify.ts";

describe("you bet bare yes answer", () => {
  it("reads you bet as yes, like the consent grammar does", () => {
    expect(consentOf("you bet").answer).toBe("yes");
    expect(bareYesNoAnswer("you bet")).toBe("yes");
    expect(bareYesNoAnswer("You bet.")).toBe("yes");
    expect(bareYesNoAnswer("you betcha")).toBe("yes");
    expect(bareYesNoAnswer("count me in")).toBe("yes");
  });

  it("does not read a longer or hedged reply as a bare yes", () => {
    expect(bareYesNoAnswer("you bet not")).toBeUndefined();
    expect(bareYesNoAnswer("maybe")).toBeUndefined();
  });
});
