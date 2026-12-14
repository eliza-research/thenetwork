import { describe, expect, test } from "vitest";
import { readSession } from "../src/api/join.ts";

describe("ui-session-signupview-shape", () => {
  test("ui-session-signupview-shape", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "peon", canJoin: true, phoneMasked: "(•••) •••-0132", signupView: "   ", membership: null }), { status: 200 })) as never; const a = await readSession(); expect(a.signupView).toBeUndefined(); expect(a.account).toBe("phone:(•••) •••-0132"); globalThis.fetch = (async () => new Response(JSON.stringify({ app: "peon", canJoin: true, phoneMasked: "(•••) •••-0132", signupView: "view\u202Eevil", membership: null }), { status: 200 })) as never; const b = await readSession(); expect(b.signupView).toBeUndefined();
    globalThis.fetch = (async () => new Response(JSON.stringify({ app: "peon", canJoin: true, phoneMasked: "(•••) •••-0132", signupView: " view1 ", membership: null }), { status: 200 })) as never; const c = await readSession(); expect(c.signupView).toBe("view1"); expect(c.account).toBe("view1");
  });
});
