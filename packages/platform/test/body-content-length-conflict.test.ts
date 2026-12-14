import { describe, expect, it } from "vitest";
import { readCapped } from "../src/body.ts";

describe("readCapped conflicting Content-Length", () => {
  it("two different declared lengths are refused unread", async () => {
    let readCalls = 0;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) { readCalls++; controller.enqueue(new TextEncoder().encode("hi")); controller.close(); },
    }, { highWaterMark: 0 });
    expect(await readCapped({ headers: new Headers({ "content-length": "2, 3" }), body }, 10)).toBe("too_large");
    expect(readCalls).toBe(0);
    const ok = new Request("https://example.com/", { method: "POST", body: "hi", headers: { "content-length": "2, 2" } });
    expect(new TextDecoder().decode(await readCapped(ok, 10) as Uint8Array)).toBe("hi");
  });
});
