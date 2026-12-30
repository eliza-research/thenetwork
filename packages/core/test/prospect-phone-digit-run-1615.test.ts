import { describe, expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";

describe("prospect phone extraction", () => {
  test("a longer digit run is not read as a phone number", () => {
    const reading = parseExternalProspectReply("my order code is 92125550102");
    expect(reading.phoneE164).toBeUndefined();
    expect(reading.intent).toBe("unclear");
  });

  test("a real number still reads as provided", () => {
    expect(parseExternalProspectReply("my cell is (212) 555-0102").phoneE164).toBe("+12125550102");
    expect(parseExternalProspectReply("text me at +1 212-555-0102").phoneE164).toBe("+12125550102");
  });
});
