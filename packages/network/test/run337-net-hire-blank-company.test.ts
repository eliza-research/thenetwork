import { describe, expect, test } from "vitest";
import { seatIdOf } from "../src/jobs.ts";
import { readHireEvidence } from "../src/peon-hire-dispatch.ts";

describe("net-hire-blank-company", () => {
  test("net-hire-blank-company", () => {
    const now = Date.UTC(2026, 11, 15, 12);
    const records = (company: string) => ({ intents: [{ id: "post-1", app: "peon", memberId: "mgr1", objective: "Hire: Backend", category: "professional", details: "business:job", horizonDays: 30, status: "active", createdAt: now - 3600000 }, { id: "search-1", app: "peon", memberId: "cand1", objective: "Find Backend", category: "professional", details: "business:search", horizonDays: 30, status: "active", createdAt: now - 3600000 }], facets: [{ id: "f1", app: "peon", memberId: "mgr1", kind: "fact", value: "Acme", tags: [`business:company:${company}`, "business:verified"], scope: "matchable", provenance: "said", confidence: 1, status: "confirmed" }, { id: "f2", app: "peon", memberId: "mgr1", kind: "goal", value: "Backend", tags: ["business:posting:post-1", "business:pay:150-200", "business:openings:1"], scope: "matchable", provenance: "said", confidence: 1, status: "confirmed" }, { id: "f3", app: "peon", memberId: "cand1", kind: "goal", value: "Cand", tags: ["business:entity:candidate"], scope: "matchable", provenance: "said", confidence: 1, status: "confirmed" }] }) as never;
    expect(readHireEvidence(records("   "), { id: seatIdOf("post-1"), manager: "mgr1" as never }, "cand1" as never, now, false).verified).toBe(false);
    expect(readHireEvidence(records("acme"), { id: seatIdOf("post-1"), manager: "mgr1" as never }, "cand1" as never, now, false).verified).toBe(true);
    expect(readHireEvidence(records("ACME"), { id: seatIdOf("post-1"), manager: "mgr1" as never }, "cand1" as never, now, false).verified).toBe(true);
    expect(readHireEvidence(records("\u200B"), { id: seatIdOf("post-1"), manager: "mgr1" as never }, "cand1" as never, now, false).verified).toBe(false);
  });
});
