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

  test("fails closed with too_large on endless empty chunks", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        controller.enqueue(new Uint8Array(new ArrayBuffer(0)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await readCapped({ headers: new Headers(), body }, 10);
    expect(res).toBe("too_large");
    expect(cancelled).toBe(true);
  });

  test("empty chunks interleaved with data do not trip the bound", async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        if (sent >= 1100) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(new ArrayBuffer(0)));
        controller.enqueue(new TextEncoder().encode("a"));
        sent++;
      },
    });
    const res = await readCappedText({ headers: new Headers(), body }, 2000);
    expect(res).toBe("a".repeat(1100));
  });
});
