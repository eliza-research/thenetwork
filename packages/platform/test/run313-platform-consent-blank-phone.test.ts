import { describe, expect, test } from "vitest";
import { lastEvents } from "../src/consent.ts";

describe("platform-consent-blank-phone", () => {
  test("platform-consent-blank-phone", () => {
    const ev = [{ e164: "", app: null, state: "opted_out", source: "test", at: 1 }] as never;
    expect(lastEvents(ev, "  ", "slop")).toEqual({});
  });
});
