import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";
describe("consentOf put me down", () => {
  test("plain commitment phrasings read as yes", () => {
    expect(consentOf("put me down for it").answer).toBe("yes");
    expect(consentOf("lock it in").answer).toBe("yes");
    expect(consentOf("will do").answer).toBe("yes");
    expect(consentOf("count me in").answer).toBe("yes");
  });
});
