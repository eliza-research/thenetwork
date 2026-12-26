import { describe, expect, test } from "vitest";
import { readCapped, readCappedText } from "@thenetwork/core/body";

describe("readCapped guards", () => {
  test("fails closed with too_large when max is non-finite or negative", async () => {
    const req = new Request("https://example.com/", { method: "POST", body: "hello" });
    expect(await readCapped(req, Number.NaN)).toBe("too_large");

    const reqNeg = new Request("https://example.com/", { method: "POST", body: "hello" });
    expect(await readCapped(reqNeg, -1)).toBe("too_large");

    const emptyReq = new Request("https://example.com/", { method: "GET" });
    expect(await readCapped(emptyReq, -1)).toBe("too_large");
  });

  test("fast-rejects duplicate comma-separated Content-Length headers exceeding max without reading body", async () => {
    let readCalls = 0;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        pull(controller) {
          readCalls++;
          controller.enqueue(new TextEncoder().encode("hi"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await readCapped(
      { headers: new Headers({ "content-length": "2, 999999999" }), body },
      10,
    );
    expect(res).toBe("too_large");
    expect(readCalls).toBe(0);
    expect(body.locked).toBe(false);
  });

  test("preserves normal bounded reads", async () => {
    const req = new Request("https://example.com/", { method: "POST", body: "ok" });
    expect(await readCappedText(req, 10)).toBe("ok");
  });
});
