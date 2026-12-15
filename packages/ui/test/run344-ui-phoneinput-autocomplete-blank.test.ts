import { describe, expect, test } from "vitest";
import { PhoneInput } from "../src/components/PhoneInput.tsx";

describe("ui-phoneinput-autocomplete-blank", () => {
  test("ui-phoneinput-autocomplete-blank", () => {
    { expect(JSON.stringify(PhoneInput({ autoComplete: "   " }))).toContain("\"autoComplete\":\"tel\""); expect(JSON.stringify(PhoneInput({ autoComplete: " TEL " }))).toContain("\"autoComplete\":\"tel\""); }
    { expect(JSON.stringify(PhoneInput({ autoComplete: "tel-national" }))).toContain("\"autoComplete\":\"tel-national\""); }
  });
});
