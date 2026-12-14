import { describe, expect, test } from "vitest";
import { readSession } from "../src/api/join.ts";

describe("ui-session-blank-masked", () => {
  test("ui-session-blank-masked", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "friends", canJoin: true, phoneMasked: "   ", membership: null }), { status: 200 })) as never;
    await expect(readSession()).resolves.toMatchObject({ result: "ReadFailed", account: "" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "friends", canJoin: true, phoneMasked: "(•••) •••-0132", membership: null }), { status: 200 })) as never;
    await expect(readSession()).resolves.toMatchObject({ result: "MayJoin" });
  });
});
