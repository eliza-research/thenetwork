import { describe, expect, test } from "vitest";
import { readSession } from "../src/api/join.ts";

describe("ui-session-reason-normalise", () => {
  test("ui-session-reason-normalise", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "ntwrk", canJoin: false, phoneMasked: "0102", membership: null, reason: " Under_Age " }), { status: 200 })) as never;
    await expect(readSession()).resolves.toMatchObject({ result: "MayNotJoin", reason: "UnderAge" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "ntwrk", canJoin: false, phoneMasked: "0102", membership: null, reason: "constructor" }), { status: 200 })) as never;
    await expect(readSession()).resolves.toMatchObject({ result: "MayNotJoin", reason: "OtherReason" });
  });
});
