// spec/browserJoin.md, "Join in the browser"
import { afterEach, describe, expect, it, vi } from "vitest";
import { joinApp, readSession, type JoinBody } from "../src/api/join.ts";

const STORY = `spec/browserJoin.md, "Join in the browser"`;

const answerWith = (data: Record<string, unknown>) => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => data })));
};

const body: JoinBody = { firstName: "Ada", birthdate: "2000-01-01", consent: { sms: true, wording: "yes" } };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe(`join first name (${STORY})`, () => {
  it("a padded saved first name is shown trimmed", async () => {
    answerWith({ membership: { firstName: "  Ada  " } });
    await expect(joinApp(body)).resolves.toEqual({ result: "JoinedOk", firstName: "Ada" });
  });

  it("a blank saved first name is no name, so the typed name stands", async () => {
    answerWith({ membership: { firstName: "   " } });
    await expect(joinApp(body)).resolves.toEqual({ result: "JoinedOk" });
  });

  it("a plain saved first name is unchanged", async () => {
    answerWith({ membership: { firstName: "Ada" } });
    await expect(joinApp(body)).resolves.toEqual({ result: "JoinedOk", firstName: "Ada" });
  });

  it("a blank prefill first name restores as empty, not as fields", async () => {
    answerWith({
      app: "peon", canJoin: true, phoneMasked: "(•••) •••-1234", signupView: "view-1", membership: null,
      joinPrefill: { firstName: "   ", viaAgent: true },
    });
    const session = await readSession("receipt-1");
    expect(session.joinPrefill).toEqual({ firstName: "", viaAgent: true });
  });

  it("a padded prefill first name restores trimmed", async () => {
    answerWith({
      app: "peon", canJoin: true, phoneMasked: "(•••) •••-1234", signupView: "view-1", membership: null,
      joinPrefill: { firstName: "  Ada ", viaAgent: false },
    });
    const session = await readSession("receipt-1");
    expect(session.joinPrefill).toEqual({ firstName: "Ada", viaAgent: false });
  });
});
