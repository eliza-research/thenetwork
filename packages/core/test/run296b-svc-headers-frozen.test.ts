import { describe, expect, test } from "vitest";
import { SVC_HEADERS, SVC_ID_HEADER, SVC_SIG_HEADER, SVC_TS_HEADER } from "../src/svc/svc-auth.ts";

describe("service header names are frozen", () => {
  test("rewriting the export does not move the service header contract", () => {
    expect(Object.isFrozen(SVC_HEADERS)).toBe(true);
    expect(() => { (SVC_HEADERS as { sig: string }).sig = "x-evil-sig"; }).toThrow();
    expect(SVC_HEADERS).toEqual({ ts: SVC_TS_HEADER, id: SVC_ID_HEADER, sig: SVC_SIG_HEADER });
  });
});
