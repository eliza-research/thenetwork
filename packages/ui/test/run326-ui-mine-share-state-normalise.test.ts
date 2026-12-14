import { describe, expect, test } from "vitest";
import { openHoldings } from "../src/api/photosMine.ts";

describe("ui-mine-share-state-normalise", () => {
  test("ui-mine-share-state-normalise", async () => {
    const shareRef = "a".repeat(42) + "A";
    globalThis.fetch = (async () => new Response(JSON.stringify({ purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2026-12-01", access: [{ firstName: "Sam", shareRef, state: " Ready " }] }] }), { status: 200 })) as never;
    const opened = await openHoldings(shareRef);
    expect(opened.photos[0]?.shares[0]?.access).toBe("GrantReady");
  });
});
