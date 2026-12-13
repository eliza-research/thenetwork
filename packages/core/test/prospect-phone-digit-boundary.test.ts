import { describe, expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";
describe("parseExternalProspectReply phone extraction boundary", () => {
  test("a long order/id digit run is not a phone number", () => {
    const r = parseExternalProspectReply("my order number is 991415555013299");
    expect(r.phoneE164).toBeUndefined();
    expect(r.intent).not.toBe("accept");
  });
  test("controls: a real separated number still extracts", () => {
    const r = parseExternalProspectReply("text me at 415-555-0132");
    expect(r.phoneE164).toBe("+14155550132");
  });
});
