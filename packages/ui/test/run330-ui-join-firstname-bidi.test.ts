import { describe, expect, test } from "vitest";
import { joinApp } from "../src/api/join.ts";

describe("ui-join-firstname-bidi", () => {
  test("ui-join-firstname-bidi", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ membership: { firstName: "Maya\u202Eevil" } }), { status: 200 })) as never; await expect(joinApp({ firstName: "Maya", birthdate: "2000-01-01", consent: { sms: true, wording: "w" } })).resolves.toEqual({ result: "JoinedOk" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ membership: { firstName: " Maya " } }), { status: 200 })) as never; await expect(joinApp({ firstName: "Maya", birthdate: "2000-01-01", consent: { sms: true, wording: "w" } })).resolves.toEqual({ result: "JoinedOk", firstName: "Maya" });
  });
});
