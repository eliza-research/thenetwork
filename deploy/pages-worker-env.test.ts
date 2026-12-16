import { describe, expect, test, vi } from "vitest";

vi.mock("./router.ts", () => ({
  default: {
    fetch: async (_req: Request, env: Record<string, string>) => Response.json(env),
  },
}));

describe("pages worker built-in site env", () => {
  test("a blank project variable does not hide the built-in value, and a padded one is trimmed", async () => {
    vi.stubGlobal("__SITE_APP_ID__", "slop");
    vi.stubGlobal("__SITE_HOST__", "slop.date");
    vi.stubGlobal("__SITE_BACKEND_ORIGIN__", "https://api.example");
    vi.resetModules();
    const worker = (await import("./pages-worker.ts")).default;
    const res = await worker.fetch(new Request("https://slop.date/"), {
      APP_ID: "  ",
      SITE_HOST: " slop.date ",
      BACKEND_ORIGIN: "",
    } as never);
    await expect(res.json()).resolves.toMatchObject({
      APP_ID: "slop",
      SITE_HOST: "slop.date",
      BACKEND_ORIGIN: "https://api.example",
    });
    vi.unstubAllGlobals();
  });
});
