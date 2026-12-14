import { describe, expect, it } from "vitest";
import { helpStatusOf } from "../src/api/homeHelp.ts";
import type { StepAnswer } from "../src/api/stepPages.ts";

const answer = (role: unknown, addressSaved: boolean): StepAnswer => ({
  reached: true,
  status: 200,
  code: "",
  data: { ok: true, role, addressSaved },
  retryAfterSeconds: undefined,
});

describe("home-help status role", () => {
  it("a padded helper role reads as the helper it names", () => {
    expect(helpStatusOf(answer(" helper ", true))).toEqual({ status: "StatusHelper", signedOut: false });
    expect(helpStatusOf(answer("\thelper\n", false))).toEqual({ status: "StatusClosed", signedOut: false });
  });

  it("a padded requester role reads as the requester it names", () => {
    expect(helpStatusOf(answer(" requester ", true))).toEqual({ status: "StatusRequesterSaved", signedOut: false });
    expect(helpStatusOf(answer(" requester", false))).toEqual({ status: "StatusRequester", signedOut: false });
  });

  it("exact, unknown, blank and non-string roles are unchanged", () => {
    expect(helpStatusOf(answer("helper", true)).status).toBe("StatusHelper");
    expect(helpStatusOf(answer(" admin ", true)).status).toBe("StatusUnknown");
    expect(helpStatusOf(answer("   ", true)).status).toBe("StatusUnknown");
    expect(helpStatusOf(answer(undefined, true)).status).toBe("StatusUnknown");
  });
});
