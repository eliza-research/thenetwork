import { describe, expect, test } from "vitest";
import { readSession } from "../src/api/join.ts";

describe("ui-join-prefill-firstname-bidi", () => {
  test("ui-join-prefill-firstname-bidi", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "peon", canJoin: true, phoneMasked: "(•••) •••-0132", signupView: "view1", membership: null, joinPrefill: { firstName: "Maya\u202Eevil", viaAgent: true } }), { status: 200 })) as never; const answer = await readSession("receipt"); expect(answer.joinPrefill).toBeUndefined();
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "peon", canJoin: true, phoneMasked: "(•••) •••-0132", signupView: "view1", membership: null, joinPrefill: { firstName: " Maya ", viaAgent: false } }), { status: 200 })) as never; await expect(readSession("receipt")).resolves.toMatchObject({ joinPrefill: { firstName: "Maya", viaAgent: false } });
  });
});
