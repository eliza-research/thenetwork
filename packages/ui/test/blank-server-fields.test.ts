import { afterEach, describe, expect, it, vi } from "vitest";
import { venueAnswerOf } from "../src/api/homeHelp.ts";
import { confirmNumberChange } from "../src/api/phone.ts";
import { readStepSession, type StepAnswer } from "../src/api/stepPages.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ok = (data: Record<string, unknown>): StepAnswer =>
  ({ reached: true, status: 200, code: "", data, retryAfterSeconds: undefined });

const stubFetch = (data: Record<string, unknown>) => {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    status: 200,
    headers: { get: () => null },
    json: async () => data,
  })));
};

describe("blank server fields", () => {
  it("a blank revealed address fails instead of revealing nothing", () => {
    expect(venueAnswerOf("reveal", ok({ address: "   " }))).toEqual({ answer: "VenueFailed" });
    expect(venueAnswerOf("reveal", ok({ address: "  12 Main St  " })))
      .toEqual({ answer: "VenueRevealed", address: "12 Main St" });
  });

  it("a blank masked number does not read as signed in", async () => {
    stubFetch({ phoneMasked: "   " });
    await expect(readStepSession()).resolves.toBe("SessionUnreadable");
    stubFetch({ phoneMasked: " +1 *** 0100 " });
    await expect(readStepSession()).resolves.toBe("SessionSignedIn");
  });

  it("a blank masked number is omitted after a move, a padded one trims", async () => {
    stubFetch({ phoneMasked: "   " });
    await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved" });
    stubFetch({ phoneMasked: " +1 *** 0100 " });
    await expect(confirmNumberChange("123456"))
      .resolves.toEqual({ answer: "PhoneConfirmMoved", phoneMasked: "+1 *** 0100" });
  });
});
