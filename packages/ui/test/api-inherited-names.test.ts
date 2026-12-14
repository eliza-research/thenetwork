// Server answers that name inherited Object properties are unknown answers, not variants:
// each one-step page API must take its documented fallback for them.
import { afterEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/api/client.ts";
import { readSession } from "../src/api/join.ts";
import { answerPhotoCheck } from "../src/api/photosCheck.ts";
import { sendPhotos } from "../src/api/photoUpload.ts";

const jsonAnswer = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("inherited Object names in server answers", () => {
  it("an error code of toString or constructor is unknown, not a shown error", async () => {
    for (const error of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      vi.stubGlobal("fetch", jsonAnswer(400, { error }));
      expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "unknown", status: 400 });
    }
    vi.stubGlobal("fetch", jsonAnswer(400, { error: "invalid_phone" }));
    expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "invalid_phone", status: 400 });
  });

  it("a block reason of toString is OtherReason", async () => {
    vi.stubGlobal("fetch", jsonAnswer(200, { canJoin: false, phoneMasked: "+1 *** *** 0102", membership: null, reason: "toString" }));
    expect((await readSession()).reason).toBe("OtherReason");
  });

  it("a refused reason of constructor is shown as other", async () => {
    vi.stubGlobal("fetch", jsonAnswer(422, { stored: 0, refused: ["constructor", "bad_type"] }));
    const file = new File(["x"], "photo.jpg", { type: "image/jpeg" });
    expect((await sendPhotos("token", [file], undefined)).refused).toEqual(["other", "bad_type"]);
  });

  it("a photo-check state of hasOwnProperty is CheckInvalid", async () => {
    vi.stubGlobal("fetch", jsonAnswer(200, { state: "hasOwnProperty" }));
    expect((await answerPhotoCheck("token", 1, { answer: "send" }, [])).answer.kind).toBe("CheckInvalid");
  });
});
