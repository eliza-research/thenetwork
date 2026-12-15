import { describe, expect, test } from "vitest";
import { checkMessage, findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-apps", () => {
  test("sim-judge-handle-apps", () => {
    { expect(checkMessage("my bereal: maya").pass).toBe(false); expect(checkMessage("twitch: maya").pass).toBe(false); expect(findContactDetails("reddit u/maya")).not.toEqual([]); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("ig: maya").pass).toBe(false); }
  });
});
