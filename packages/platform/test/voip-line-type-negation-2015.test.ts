import { expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

test("a line type that says it is not VoIP is not a VoIP line", () => {
  for (const lineType of ["non-voip", "nonvoip", "not_voip", "not a voip line", "no voip", "voip-free", "mobile_voip_free"]) {
    expect(isVoipLineType(lineType), lineType).toBe(false);
  }
});

test("real VoIP line types still count", () => {
  for (const lineType of ["voip", "fixed_voip", "non_fixed_voip", "non-fixed-voip", "virtual", "mobile"]) {
    expect(isVoipLineType(lineType), lineType).toBe(lineType !== "mobile");
  }
});
