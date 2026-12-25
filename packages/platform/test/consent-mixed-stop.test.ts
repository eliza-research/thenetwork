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

test("mixed Spanish ALTO and STOP ALL repetition is a global opt-out", () => {
  for (const text of ["ALTO STOP ALL", "STOP ALL ALTO", "ALTO STOP ALL POR FAVOR", "PLEASE ALTO STOP ALL"]) {
    expect(detectKeyword(text), text).toBe("stop_all");
  }
  expect(detectKeyword("ALTO ALTO")).toBe("stop");
});

test("a tail that negates or scopes STOP ALL is not a whole-message opt-out", () => {
  for (const text of ["STOP ALL EXCEPT DATING", "STOP ALL BUT DATING", "STOP ALL NOT DATING", "STOP ALL ONLY DATING", "ALTO STOP ALL EXCEPT DATING"]) {
    expect(detectKeyword(text), text).toBeUndefined();
  }
});

test("long STOP repetition is read without regex backtracking", () => {
  const matching = Array.from({ length: 200 }, () => "STOP PLEASE").join(" ") + " STOP ALL";
  const nonMatching = Array.from({ length: 200 }, () => "STOP PLEASE").join(" ") + " X";
  const started = performance.now();
  expect(detectKeyword(matching)).toBe("stop_all");
  expect(detectKeyword(nonMatching)).toBeUndefined();
  expect(performance.now() - started).toBeLessThan(1000);
});
