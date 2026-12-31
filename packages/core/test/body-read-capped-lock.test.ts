import { describe, expect, test } from "vitest";
import { readCapped } from "../src/body.ts";

describe("readCapped reader lock", () => {
  test("releases the lock after a bounded read and after refusing an oversized body", async () => {
    const ok = new Response("hello").body!;
    expect(await readCapped({ headers: new Headers(), body: ok }, 10)).toEqual(new TextEncoder().encode("hello"));
    expect(ok.locked).toBe(false);

    const big = new Response("hello world").body!;
    expect(await readCapped({ headers: new Headers(), body: big }, 5)).toBe("too_large");
    expect(big.locked).toBe(false);
  });

  test("releases the lock when the stream errors", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("boom"));
      },
    });
    await expect(readCapped({ headers: new Headers(), body }, 10)).rejects.toThrow("boom");
    expect(body.locked).toBe(false);
  });
});
