import { describe, expect, test } from "vitest";
import { helpStatusOf } from "../src/api/homeHelp.ts";

describe("ui-homehelp-status-role-normalise", () => {
  test("ui-homehelp-status-role-normalise", () => {
    expect(helpStatusOf({ reached: true, status: 200, code: "", data: { ok: true, addressSaved: true, role: " Helper " }, retryAfterSeconds: undefined })).toEqual({ status: "StatusHelper", signedOut: false });
    expect(helpStatusOf({ reached: true, status: 200, code: "", data: { ok: true, addressSaved: false, role: "requester" }, retryAfterSeconds: undefined })).toEqual({ status: "StatusRequester", signedOut: false });
  });
});
