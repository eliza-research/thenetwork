import { describe, expect, test } from "vitest";
import { PhotoRelayService } from "../src/photo-relay.ts";
describe("pickOnPage duplicate picks", () => {
  test("the same photo twice stores once and is not a set", async () => {
    const service = new PhotoRelayService({ now: () => 1000 } as never);
    const calls: unknown[][] = [];
    const tx = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve(calls.length === 1 ? [{ revision: 2 }] : []);
    }) as never;
    const link = { id: "link1", draftId: "draft1", draftRevision: 1 } as never;
    const out = await service.pickOnPage(tx, link, ["p1", "p1"]);
    expect(out).toEqual({ revision: 2 });
    expect(calls[0]?.[0]).toEqual(["p1"]);
    expect(calls[0]?.[1]).toBe(false);
  });
});
