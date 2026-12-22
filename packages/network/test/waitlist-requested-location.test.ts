import { describe, expect, test } from "vitest";
import { parseJoinText } from "../service/service.ts";

const DAY_KEY = 20261222;

describe("waitlist requestedLocation", () => {
  test("a trailing clause after the city is not stored as part of the waitlist city", () => {
    expect(parseJoinText("Sam, 1995, Austin and love hiking", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Austin",
    });
    expect(parseJoinText("Sam, 1995, Berlin thanks", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Berlin",
    });
    expect(parseJoinText("Sam, 1995, Berlin thank you!", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Berlin",
    });
    expect(parseJoinText("Sam, 1995, Berlin, thanks", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Berlin",
    });
  });

  test("plain waitlist cities still parse whole", () => {
    expect(parseJoinText("Konstantin, 1990, Berlin", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Berlin",
    });
    expect(parseJoinText("Sam, 1995, Austin, TX", [], true, DAY_KEY)).toMatchObject({
      invalidHome: true,
      requestedLocation: "Austin, TX",
    });
  });
});
