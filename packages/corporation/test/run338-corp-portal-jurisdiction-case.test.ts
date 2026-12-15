import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-jurisdiction-case", () => {
  test("corp-portal-jurisdiction-case", async () => {
    let seen: { jurisdiction?: string } = {}; const engine = { deliverCandidateAedtNotice: (input: never) => { seen = input; return { ok: true, notice: {} }; } } as never;
    await handleNtwrkWorkPortalRequest(engine, { method: "POST", path: "/ntwrk-work/candidates/notice", body: { candidateId: "c1", candidateAge: 30, jurisdiction: "CO" } }); expect(seen.jurisdiction).toBe("co");
    await handleNtwrkWorkPortalRequest(engine, { method: "POST", path: "/ntwrk-work/candidates/notice", body: { candidateId: "c1", candidateAge: 30, jurisdiction: "nyc" } }); expect(seen.jurisdiction).toBe("nyc");
  });
});
