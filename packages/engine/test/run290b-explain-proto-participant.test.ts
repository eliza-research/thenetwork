import { describe, expect, it } from "vitest";
import { explain } from "../src/explain.ts";
describe("explain __proto__ participant", () => {
  it("records the explanation under the id", () => {
    const w = {
      events: [],
      get: () => undefined,
      intentById: new Map(),
      pack: { explain: { facetPhrase: {}, publicWords: [], safeFallback: "A good fit." } },
    } as never;
    const c = { participants: ["__proto__"], objective: "Coffee", kind: "meetup", evidence: {}, exploration: false } as never;
    const r = explain(w, c);
    expect(Object.keys(r.explanations)).toEqual(["__proto__"]);
    expect(typeof r.explanations["__proto__"]).toBe("string");
  });
});
