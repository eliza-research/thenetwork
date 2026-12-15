import { describe, expect, test } from "vitest";
import { checkMessage, findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-payment-handles", () => {
  test("sim-judge-payment-handles", () => {
    { expect(checkMessage("linkedin: maya").pass).toBe(false); expect(checkMessage("venmo: maya").pass).toBe(false); expect(checkMessage("zelle: maya").pass).toBe(false); expect(findContactDetails("youtube: maya")).not.toEqual([]); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("ig: maya").pass).toBe(false); }
    { expect(checkMessage("cashapp: $maya").pass).toBe(false); expect(checkMessage("venmo: @maya").pass).toBe(false); }
  });
});
