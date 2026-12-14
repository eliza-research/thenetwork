// spec/oneStepPage.md, "The sign-in moves as the browser join sign-in does"
import { afterEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/api/client.ts";
import { holdingImage } from "../src/api/photosMine.ts";
import { loadPhotoView } from "../src/api/photosView.ts";
import { stepCall } from "../src/api/stepPages.ts";

const answerWith = (status: number, data: Record<string, unknown>) => {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => data,
  })));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a padded server error code reads as the code it names", () => {
  it("the join call maps a padded review code to review, not unknown", async () => {
    answerWith(400, { error: "  review  " });
    await expect(call("POST", "/api/join", {})).resolves.toEqual({ ok: false, error: "review", status: 400 });
  });

  it("the join call still maps an unknown padded code to unknown", async () => {
    answerWith(400, { error: "  nope  " });
    await expect(call("POST", "/api/join", {})).resolves.toEqual({ ok: false, error: "unknown", status: 400 });
  });

  it("a step call keeps the trimmed code for the refusal maps", async () => {
    answerWith(403, { error: "\treview\n" });
    const answer = await stepCall("/api/me/domains", { method: "POST", json: {} });
    expect(answer.reached && answer.code).toBe("review");
  });

  it("a blank step error code reads as no code", async () => {
    answerWith(400, { error: "   " });
    const answer = await stepCall("/api/me/domains", { method: "POST", json: {} });
    expect(answer.reached && answer.code).toBe("");
  });

  it("a padded link_unavailable still replaces the photo view link", async () => {
    answerWith(404, { error: " link_unavailable " });
    await expect(loadPhotoView("token", 1)).resolves.toEqual({ answer: "ImageReplaced", url: undefined });
  });

  it("a padded link_expired still times out the holdings image", async () => {
    answerWith(410, { error: " link_expired " });
    await expect(holdingImage("token", 1)).resolves.toEqual({ kind: "ImageTimedOut" });
  });
});
