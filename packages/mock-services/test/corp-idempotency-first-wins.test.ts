import { describe, expect, test } from "vitest";
import { beginCorpIdempotency } from "../src/corp-helpers.ts";

describe("corp idempotency first save wins", () => {
  test("a racing second save cannot overwrite the stored response", async () => {
    const ctx = { state: { corp: { idempotency: new Map() } } } as never;
    const req = () => new Request("http://mock/mock/corp/sponsorship/proposals",
      { method: "POST", headers: { "idempotency-key": "k1" } });
    const first = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 1 });
    const racing = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 1 });
    first.save(201, { id: 1 });
    racing.save(500, { id: 2 });
    const replay = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 1 });
    expect(replay.hit?.response.status).toBe(201);
    expect(replay.hit?.response.headers.get("x-idempotent-replayed")).toBe("true");
    await expect(replay.hit!.response.json()).resolves.toEqual({ id: 1 });
  });
  test("path and key boundaries cannot spell the same idempotency scope", () => {
    const ctx = { state: { corp: { idempotency: new Map() } } } as never;
    const req = (key: string) => new Request("http://mock/mock/corp/sponsorship/proposals",
      { method: "POST", headers: { "idempotency-key": key } });
    const first = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req("k"), "/proposals:archive", { a: 1 });
    first.save(201, { id: 1 });
    const other = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req("archive:k"), "/proposals", { a: 1 });
    expect(other.hit).toBeUndefined();
    other.save(202, { id: 2 });
    const replay = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req("archive:k"), "/proposals", { a: 1 });
    expect(replay.hit?.response.status).toBe(202);
  });
});
