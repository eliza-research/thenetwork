import { describe, expect, test } from "vitest";
import { SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

describe("corp-ats-blank-skill-dept", () => {
  test("corp-ats-blank-skill-dept", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ jobs: [{ id: 1, title: "Eng", absolute_url: "https://example.test/j/1", location: { name: "NYC" }, metadata: [] }] }), { status: 200, headers: { "content-type": "application/json" } });
    const adapter = new SanctionedAtsIntakeAdapter({ clock: { now: () => 0 }, fetchImpl } as never);
    const res: any = await adapter.syncBoard({ system: "greenhouse", slug: "acme", city: "nyc", tags: ["skill:", "skill: TypeScript ", "skill:typescript", "job_type:"] } as never);
    expect(res.ok).toBe(true);
    expect(res.roles[0].department).toBe("engineering");
  });
});
