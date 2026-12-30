import { describe, expect, test } from "vitest";
import { PhotoRelayService } from "../src/photo-relay.ts";
describe("snapshotView duplicate items", () => {
  test("the same item twice stores once", async () => {
    const service = new PhotoRelayService({ now: () => 1000 } as never);
    const calls: unknown[][] = [];
    const tx = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve([]);
    }) as never;
    await service.snapshotView(tx, "link1", ["p1", "p1", "p2"]);
    expect(calls[0]?.[0]).toEqual(["p1", "p2"]);
    expect(calls[0]?.[1]).toBe("link1");
  });
});
