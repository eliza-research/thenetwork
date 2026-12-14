import { describe, expect, test } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

describe("ui-stepcall-form-content-type", () => {
  test("ui-stepcall-form-content-type", async () => {
    let seen: Record<string, string> = {}; globalThis.fetch = (async (_url: string, init: { headers: Record<string, string> }) => { seen = init.headers; return new Response(JSON.stringify({}), { status: 200 }); }) as never; const form = new FormData(); form.append("photo", new Blob(["x"], { type: "image/jpeg" }), "x.jpg"); await stepCall("/api/photos/upload", { method: "POST", form, headers: { "Content-Type": "multipart/form-data", "x-photo-upload-link": "t" } }); expect(Object.keys(seen).some(k => k.toLowerCase() === "content-type")).toBe(false); expect(seen["x-photo-upload-link"]).toBe("t");
    let sent = ""; globalThis.fetch = (async (_url: string, init: { body: string; headers: Record<string, string> }) => { sent = init.body; seen = init.headers; return new Response(JSON.stringify({}), { status: 200 }); }) as never; await stepCall("/api/me", { method: "POST", json: { a: 1 } }); expect(seen["content-type"]).toBe("application/json"); expect(JSON.parse(sent)).toEqual({ a: 1 });
  });
});
