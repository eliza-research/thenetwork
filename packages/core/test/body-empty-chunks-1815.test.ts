import { describe, expect, test } from "vitest";
import { readCapped, readCappedText } from "../src/body.ts";

describe("readCapped empty chunks", () => {
  test("refuses an unbounded stream of empty chunks instead of reading it forever", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
      { pull(controller) { pulls++; controller.enqueue(new Uint8Array(new ArrayBuffer(0))); } },
      { highWaterMark: 0 },
    );
    expect(await readCapped({ headers: new Headers(), body }, 10)).toBe("too_large");
    expect(pulls).toBeLessThanOrEqual(12);
  });
  test("still reads a cap-sized body delivered in one-byte chunks", async () => {
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(new TextEncoder().encode("x"));
        controller.close();
      },
    });
    expect(await readCappedText({ headers: new Headers(), body }, 10)).toBe("xxxxxxxxxx");
  });
});
