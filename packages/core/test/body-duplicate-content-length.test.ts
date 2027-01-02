import { describe, expect, test } from "vitest";
import { readCapped } from "../src/body.ts";

const req = (contentLength: string | null, text: string) => ({
  headers: new Headers(contentLength ? { "content-length": contentLength } : {}),
  body: new Response(text).body,
});

describe("readCapped duplicate Content-Length", () => {
  test("conflicting copies fail closed instead of reading the body", async () => {
    expect(await readCapped(req("5, 6", "hello"), 100)).toBe("too_large");
    expect(await readCapped(req("6, 5", "hello"), 100)).toBe("too_large");
  });

  test("identical copies and a single value still read normally", async () => {
    const dup = await readCapped(req("5, 5", "hello"), 100);
    expect(dup).not.toBe("too_large");
    expect(new TextDecoder().decode(dup as Uint8Array)).toBe("hello");
    const single = await readCapped(req("5", "hello"), 100);
    expect(single).not.toBe("too_large");
    expect((single as Uint8Array).length).toBe(5);
  });

  test("over-cap and malformed values still fail closed", async () => {
    expect(await readCapped(req("101", "hello"), 100)).toBe("too_large");
    expect(await readCapped(req("5x", "hello"), 100)).toBe("too_large");
  });
});
