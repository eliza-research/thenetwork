import { describe, expect, test } from "vitest";
import { openHoldings } from "../src/api/photosMine.ts";

describe("ui-mine-addedon-impossible", () => {
  test("ui-mine-addedon-impossible", async () => {
    const list = { purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2026-02-30", access: [] }] }; globalThis.fetch = (async () => new Response(JSON.stringify(list), { status: 200 })) as never; await expect(openHoldings("token")).resolves.toMatchObject({ answer: { kind: "OpenFailed" }, photos: [] });
    globalThis.fetch = (async () => new Response(JSON.stringify({ purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2026-02-28", access: [] }] }), { status: 200 })) as never; await expect(openHoldings("token")).resolves.toMatchObject({ answer: { kind: "OpenListed", photos: 1 } });
  });
});
