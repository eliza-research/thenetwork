import { describe, expect, test } from "vitest";
import { filterLanesForAge } from "../src/components/LanePicker.tsx";

describe("lane age filtering", () => {
  test("a lane listed twice is kept once for a minor", () => {
    expect(filterLanesForAge(["friendship", "friendship", "dating"], 16)).toEqual(["friendship"]);
  });

  test("distinct allowed lanes keep their order for an adult", () => {
    expect(filterLanesForAge(["dating", "friendship", "dating", "business"], 30)).toEqual(["dating", "friendship", "business"]);
  });
});
