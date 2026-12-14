import { describe, expect, test } from "vitest";
import { handle, type Env } from "./router.ts";

const NOW = Date.UTC(2026, 9, 8, 15, 0, 0);
const env: Env = {
  ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
  BACKEND_ORIGIN: "https://api.example.test",
  APP_ID: "slop",
  SITE_HOST: "slop.date",
  PLATFORM_PROXY_SECRET: "test-proxy-secret",
  SHORTLINK_TARGETS: {
    userinfo: "https://member:secret@slop.date/join",
    user_only: "https://member@slop.date/join",
    plain: "https://slop.date/join",
    relative: "/join",
  },
};

describe("shortlink targets", () => {
  test("a same-host target carrying credentials is refused", async () => {
    for (const slug of ["userinfo", "user_only"]) {
      const res = await handle(new Request(`https://slop.date/r/${slug}`), env, fetch, () => NOW);
      expect(res.status, slug).toBe(400);
      expect(res.headers.get("location"), slug).toBeNull();
    }
  });

  test("plain same-host and relative targets still redirect", async () => {
    const plain = await handle(new Request("https://slop.date/r/plain"), env, fetch, () => NOW);
    expect(plain.status).toBe(302);
    expect(plain.headers.get("location")).toBe("https://slop.date/join");
    const relative = await handle(new Request("https://slop.date/r/relative"), env, fetch, () => NOW);
    expect(relative.status).toBe(302);
    expect(relative.headers.get("location")).toBe("/join");
  });
});
