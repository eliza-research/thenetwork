import { expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

test("mixed STOP and STOP ALL repetition is a global opt-out", () => {
  for (const text of ["STOP STOP ALL", "STOP ALL STOP", "PLEASE STOP STOP ALL", "STOP ALL STOP PLEASE", "STOPALL STOP", "STOP STOPALL"]) {
    expect(detectKeyword(text), text).toBe("stop_all");
  }
  expect(detectKeyword("STOP STOP")).toBe("stop");
  for (const text of ["do not stop all", "stop all dating", "stop by later"]) {
    expect(detectKeyword(text), text).toBeUndefined();
  }
});
