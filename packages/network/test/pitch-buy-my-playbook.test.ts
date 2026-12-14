import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-playbook", () => {
  test("pitch-buy-my-playbook", () => {
    expect(isPitchSlapMessage("Buy my playbook")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
