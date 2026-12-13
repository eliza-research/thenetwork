import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { inferWorkMode, SanctionedAtsIntakeAdapter } from "../src/hiring/ats-intake.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

function makeGreenhouseFetch(
  jobs: ReadonlyArray<{ id: string; title: string; location: string; content: string }>,
): typeof fetch {
  return async () =>
    new Response(
      JSON.stringify({
        jobs: jobs.map((job) => ({
          id: job.id,
          title: job.title,
          location: { name: job.location },
          absolute_url: `https://boards.greenhouse.io/acme/jobs/${job.id}`,
          content: job.content,
        })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
}

describe("SanctionedAtsIntakeAdapter work mode inference", () => {
  it("does not classify negated remote or hybrid job descriptions as remote or hybrid", async () => {
    const adapter = new SanctionedAtsIntakeAdapter({
      clock: new SimClock(START_MS),
      fetchImpl: makeGreenhouseFetch([
        {
          id: "onsite_not_remote",
          title: "Backend Engineer",
          location: "New York, NY",
          content: "Onsite only in NYC (not remote). Build Postgres APIs.",
        },
        {
          id: "onsite_non_remote",
          title: "Platform Engineer",
          location: "New York, NY",
          content: "Non-remote engineering role based in our NYC office.",
        },
        {
          id: "onsite_refused_both",
          title: "Systems Engineer",
          location: "New York, NY",
          content: "No remote or hybrid work. Remote work is not available for this role.",
        },
        {
          id: "hybrid_not_remote",
          title: "Product Engineer",
          location: "New York, NY",
          content: "Hybrid 3 days in office in NYC; not a remote role.",
        },
      ]),
    });

    const res = await adapter.syncBoard({
      system: "greenhouse",
      slug: "acme",
      companyName: "Acme Corp",
      city: "nyc",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const byId = new Map(res.roles.map((r) => [r.roleId, r.workMode]));
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_onsite_not_remote")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_onsite_non_remote")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_onsite_refused_both")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_hybrid_not_remote")).toBe("hybrid");
  });

  it("keeps genuine remote and hybrid roles accurate", async () => {
    const adapter = new SanctionedAtsIntakeAdapter({
      clock: new SimClock(START_MS),
      fetchImpl: makeGreenhouseFetch([
        {
          id: "remote_location",
          title: "Staff Engineer",
          location: "Remote - US",
          content: "Build distributed TypeScript services.",
        },
        {
          id: "remote_not_hybrid",
          title: "Senior Engineer",
          location: "New York, NY",
          content: "Not hybrid, fully remote backend position.",
        },
        {
          id: "hybrid_plain",
          title: "Frontend Engineer",
          location: "New York, NY",
          content: "Hybrid role based in Manhattan.",
        },
      ]),
    });

    const res = await adapter.syncBoard({
      system: "greenhouse",
      slug: "acme",
      companyName: "Acme Corp",
      city: "nyc",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const byId = new Map(res.roles.map((r) => [r.roleId, r.workMode]));
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_remote_location")).toBe("remote");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_remote_not_hybrid")).toBe("remote");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_hybrid_plain")).toBe("hybrid");
  });

  it("handles compound negated subjects, negated titles, and bare remote/hybrid tags", async () => {
    const adapter = new SanctionedAtsIntakeAdapter({
      clock: new SimClock(START_MS),
      fetchImpl: makeGreenhouseFetch([
        {
          id: "compound_or_not_available",
          title: "Backend Engineer",
          location: "New York, NY",
          content: "Hybrid or remote is not available for this onsite NYC position.",
        },
        {
          id: "compound_slash_not_offered",
          title: "Platform Engineer",
          location: "New York, NY",
          content: "In-office role in NYC. Remote/hybrid is not offered.",
        },
        {
          id: "compound_work_not_available",
          title: "Infra Engineer",
          location: "New York, NY",
          content: "Remote/hybrid work is not available; we are not open to remote or hybrid candidates.",
        },
        {
          id: "negated_title_only",
          title: "Backend Engineer (Not Remote)",
          location: "New York, NY",
          content: "Build Postgres APIs with our core team in Manhattan.",
        },
        {
          id: "hybrid_negated_title",
          title: "Staff Engineer (Hybrid - Not Remote)",
          location: "New York, NY",
          content: "Build distributed services with our core team in Manhattan.",
        },
      ]),
    });

    const res = await adapter.syncBoard({
      system: "greenhouse",
      slug: "acme",
      companyName: "Acme Corp",
      city: "nyc",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const byId = new Map(res.roles.map((r) => [r.roleId, r.workMode]));
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_compound_or_not_available")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_compound_slash_not_offered")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_compound_work_not_available")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_negated_title_only")).toBe("onsite");
    expect(byId.get("role_greenhouse_ats_greenhouse_acme_hybrid_negated_title")).toBe("hybrid");

    expect(inferWorkMode(["remote"], "Build Postgres APIs.")).toBe("remote");
    expect(inferWorkMode(["hybrid"], "Build Postgres APIs.")).toBe("hybrid");
    expect(inferWorkMode(["remote"], "Backend Engineer (Not Remote) Build Postgres APIs.")).toBe("onsite");
    expect(inferWorkMode(["hybrid"], "Remote/hybrid is not offered.")).toBe("onsite");
  });
});
