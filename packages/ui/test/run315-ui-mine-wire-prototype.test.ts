import { describe, expect, test } from "vitest";
import { openHoldings } from "../src/api/photosMine.ts";

describe("ui-mine-wire-prototype", () => {
  test("ui-mine-wire-prototype", () => {
    // stub fetch: 200 { purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2026-11-21", access: [{ firstName: "Sam", shareRef, state: "toString" }] }] }
    expect((await openHoldings("t")).photos[0]!.shares[0]!.access).toBe(grantAccessOf("WireUnknown"));
  });
});
