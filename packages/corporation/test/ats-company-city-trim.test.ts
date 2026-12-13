import { describe, expect, test } from "vitest";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";
describe("ATS sync trimming", () => {
  test("padded company and city still sync and store trimmed values", async () => {
    const adapter = new SanctionedAtsIntakeAdapter({
      clock: { now: () => Date.UTC(2026, 11, 13) } as never,
      fetchImpl: (async () => Response.json({
        jobs: [{ id: 7, title: "Engineer", location: { name: "New York" }, content: "Build things" }],
      })) as never,
    });
    const res = await adapter.syncBoard({
      system: "greenhouse", slug: "acme", companyName: " Acme ", city: " NYC " as never, tags: [" engineering ", "engineering"],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.roles[0]?.companyName).toBe("Acme");
      expect(res.roles[0]?.city).toBe("nyc");
    }
  });
});
