import { describe, expect, test } from "vitest";
import { readCapped } from "../src/body.ts";

describe("plat-body-declared-length-smaller", () => {
  test("plat-body-declared-length-smaller", async () => {
    const req = { headers: new Headers({ "content-length": "2" }), body: new Response("hello").body };
    expect(await readCapped(req as never, 10)).toBe("too_large");
    const exact = { headers: new Headers({ "content-length": "5" }), body: new Response("hello").body };
    const bytes = await readCapped(exact as never, 10);
    expect(bytes === "too_large" ? -1 : bytes.length).toBe(5);
  });
});
