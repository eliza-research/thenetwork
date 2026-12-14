import { describe, expect, test } from "vitest";
import { beginCorpIdempotency } from "../src/corp-helpers.ts";

describe("corp idempotency concurrent duplicate", () => {
  const req = () =>
    new Request("http://mock/mock/corp/sponsorship/proposals", {
      method: "POST",
      headers: { "idempotency-key": "k-concurrent" },
    });

  test("a second begin while the first is in flight does not execute again", async () => {
    const ctx = { state: { corp: { idempotency: new Map() } } } as never;
    const first = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 1 });
    expect(first.hit).toBeUndefined();

    const racing = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 1 });
    expect(racing.hit?.response.status).toBe(409);
    await expect(racing.hit!.response.json()).resolves.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });

    const conflicting = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 2 });
    expect(conflicting.hit?.response.status).toBe(409);
    await expect(conflicting.hit!.response.json()).resolves.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    first.save(201, { id: 1 });
    const replay = beginCorpIdempotency(ctx, "corp_sponsorship" as never, req(), "/proposals", { a: 1 });
    expect(replay.hit?.response.status).toBe(201);
    expect(replay.hit?.response.headers.get("x-idempotent-replayed")).toBe("true");
    await expect(replay.hit!.response.json()).resolves.toEqual({ id: 1 });
  });
});
