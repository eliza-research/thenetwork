import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";
import { addMember, call, connect, origin, PHONE_A, setup } from "./harness.ts";

describe("daily profile cap counts only calls that save or send something", () => {
  test("releaseHit returns a reservation only inside its own fixed window", async () => {
    const store = new MemoryOAuthStore();
    expect(await store.hit("profile:grant:g", 86_400_000, 1_000)).toBe(1);
    expect(await store.hit("profile:grant:g", 86_400_000, 2_000)).toBe(2);
    await store.releaseHit("profile:grant:g", 86_400_000, 3_000);
    expect(await store.hit("profile:grant:g", 86_400_000, 4_000)).toBe(2);
    // A release stamped in the previous window must not decrement the new window.
    expect(await store.hit("profile:grant:g", 86_400_000, 86_400_000)).toBe(1);
    await store.releaseHit("profile:grant:g", 86_400_000, 4_000);
    expect(await store.hit("profile:grant:g", 86_400_000, 86_400_001)).toBe(2);
  });

  test("five refused set_availability calls do not exhaust the cap for later saves", async () => {
    let downstreamDown = true;
    const env = setup({
      setAvailability: async () => downstreamDown
        ? { ok: false, error: "unavailable" }
        : { ok: true, summary: "Tue after 6pm" },
    });
    await addMember(env, PHONE_A, [{ app: "friends", state: "active" }]);
    const conn = await connect(env, "friends.help", PHONE_A);
    const token = conn.token.access_token as string;
    const url = `${origin("friends.help")}/mcp`;

    for (let i = 0; i < 5; i++) {
      const refused = await call(env, url, "set_availability", { days: ["tue"] }, { token });
      expect(refused.res.status).toBe(200);
      expect(refused.body!.result.isError).toBe(true);
    }

    downstreamDown = false;
    for (let i = 0; i < 5; i++) {
      const saved = await call(env, url, "set_availability", { days: ["tue"] }, { token });
      expect(saved.res.status).toBe(200);
      expect(saved.body!.result.structuredContent.saved).toBe(true);
    }
    const capped = await call(env, url, "set_availability", { days: ["fri"] }, { token });
    expect(capped.res.status).toBe(429);
  });
});
