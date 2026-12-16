import { describe, expect, test } from "vitest";
import { checkMessage, findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-po-box-discord", () => {
  test("sim-judge-po-box-discord", () => {
    { expect(checkMessage("discord: maya").pass).toBe(false); expect(checkMessage("reddit: maya").pass).toBe(false); expect(checkMessage("send it to PO Box 123").pass).toBe(false); expect(findContactDetails("steam: maya")).not.toEqual([]); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("ig: maya").pass).toBe(false); }
  });
});
