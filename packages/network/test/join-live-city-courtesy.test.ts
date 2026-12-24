import { describe, expect, test } from "vitest";
import { parseJoinText } from "../service/service.ts";

const DAY_KEY = 20261222;

describe("join live city with a trailing courtesy", () => {
  test("a live city followed by thanks is the home city, not a waitlist city", () => {
    for (const text of ["Ari, 1998, NYC thanks", "Ari, 1998, NYC thank you!", "Ari, 1998, Brooklyn thanks"]) {
      const said = parseJoinText(text, [], true, DAY_KEY);
      expect(said).toMatchObject({ name: "Ari", homeCity: "nyc" });
      expect(said.invalidHome).toBeUndefined();
      expect(said.requestedLocation).toBeUndefined();
    }
    expect(parseJoinText("Ari, 1998, Hoboken thanks", [], true, DAY_KEY)).toMatchObject({ homeCity: "nyc", neighborhood: "Hoboken" });
  });

  test("a non-live city followed by thanks still goes to the waitlist", () => {
    expect(parseJoinText("Sam, 1995, Berlin thanks", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Berlin",
    });
  });
});
