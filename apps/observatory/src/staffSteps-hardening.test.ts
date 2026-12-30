import { describe, expect, it } from "vitest";
import { staffStepRoutes } from "./staffSteps.ts";
import type { StaffUser } from "./types.ts";

const adminUser: StaffUser = {
  id: "ops@thenetwork.test",
  grants: [{ role: "admin", app: "*" }],
  roles: ["admin"],
} as unknown as StaffUser;

function makeRoutes(forwarded: string[], app: "career" | "friendship" = "career") {
  return staffStepRoutes({
    identified: fn => req => fn(req, adminUser),
    appOf: () => app,
    mode: () => "real",
    modeRefusal: () => undefined,
    record: async () => undefined,
    forwarder: async () => async (_actor, _method, path) => {
      forwarded.push(path);
      return { status: 200, json: { ok: true } };
    },
    json: (data, status = 200) => Response.json(data, { status }),
  });
}

describe("apps/observatory/src/staffSteps hardening", () => {
  it("rejects NUL and ASCII control characters in decoded :id with 400 before forwarding", async () => {
    const forwarded: string[] = [];
    const routes = makeRoutes(forwarded);
    const closeRoute = routes["/api/staff/postings/:id/close"]!.POST!;

    const nulReq = Object.assign(
      new Request("http://127.0.0.1/api/staff/postings/post%001/close", {
        method: "POST",
        body: JSON.stringify({ reason: "duplicate" }),
      }),
      { params: { id: "post%001" } },
    );
    const nulRes = await closeRoute(nulReq);
    expect(nulRes.status).toBe(400);
    expect((await nulRes.json() as { code: string }).code).toBe("bad_id");

    const ctrlReq = Object.assign(
      new Request("http://127.0.0.1/api/staff/postings/post%1f1/close", {
        method: "POST",
        body: JSON.stringify({ reason: "duplicate" }),
      }),
      { params: { id: "post%1f1" } },
    );
    const ctrlRes = await closeRoute(ctrlReq);
    expect(ctrlRes.status).toBe(400);
    expect(forwarded).toHaveLength(0);
  });

  it("rejects missing required :id or :revision params instead of forwarding empty path segments", async () => {
    const forwarded: string[] = [];
    const routes = makeRoutes(forwarded);
    const judgedRoute = routes["/api/staff/review/judged/:id/:revision"]!.GET!;

    const missingIdReq = Object.assign(
      new Request("http://127.0.0.1/api/staff/review/judged"),
      { params: {} },
    );
    const missingIdRes = await judgedRoute(missingIdReq);
    expect(missingIdRes.status).toBe(400);
    expect((await missingIdRes.json() as { code: string }).code).toBe("bad_id");

    const missingRevReq = Object.assign(
      new Request("http://127.0.0.1/api/staff/review/judged/opp-1"),
      { params: { id: "opp-1" } },
    );
    const missingRevRes = await judgedRoute(missingRevReq);
    expect(missingRevRes.status).toBe(400);
    expect((await missingRevRes.json() as { code: string }).code).toBe("bad_revision");
    expect(forwarded).toHaveLength(0);
  });
});
