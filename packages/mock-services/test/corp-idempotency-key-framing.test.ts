import { describe, expect, it } from "vitest";
import { beginCorpIdempotency } from "../src/corp-helpers.ts";
const ctx = () => ({ state: { corp: { idempotency: new Map() } } }) as never;
const req = (key: string) => new Request("https://example.com/x", {
  method: "POST", headers: { "idempotency-key": key },
});
describe("corp idempotency key framing", () => {
  it("keeps colon-shifted path/key pairs apart", () => {
    const c = ctx();
    const first = beginCorpIdempotency(c, "corp_treasury" as never, req("c"), "/a:b", { x: 1 });
    first.save(200, { ok: true });
    const second = beginCorpIdempotency(c, "corp_treasury" as never, req("b:c"), "/a", { x: 1 });
    expect(second.hit).toBeUndefined();
  });
});
