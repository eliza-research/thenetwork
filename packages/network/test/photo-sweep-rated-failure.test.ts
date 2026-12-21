import { describe, expect, test } from "vitest";
import { sweepPhotos } from "../service/photoSweep.ts";

describe("sweepPhotos rated query failure", () => {
  test("a failing rated query is logged and the sweep resolves", async () => {
    const logs: string[] = [];
    let calls = 0;
    const tx = () => Promise.resolve([]);
    const runtime = {
      app: { id: "love" },
      scoped: async (fn: (tx: never) => Promise<unknown>) => {
        calls++;
        if (calls === 1) return fn(tx as never);
        throw new Error("rated query down");
      },
    };
    await expect(sweepPhotos({
      photos: { sweep: async () => {}, ratingAllowed: async () => true },
      runtimes: [runtime],
      dropRatings: async () => {},
      log: (line: string) => logs.push(line),
      now: () => 0,
    } as never)).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain("rated photos on love wait for the next tick");
  });
});
