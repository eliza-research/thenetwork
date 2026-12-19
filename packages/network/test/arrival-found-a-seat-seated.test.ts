import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("found a seat seated cue", () => {
  it("reads found/saved seat, booth and spot forms as seated, like found a table", () => {
    for (const body of ["found a seat", "found a booth", "found a spot", "saved a seat", "saved you a seat", "saved seats", "found a table", "grabbed seats"]) {
      expect(parseArrivalText(body)?.state).toBe("seated");
    }
  });

  it("reads bare and plural seating nouns as seated, not as a found person", () => {
    for (const body of ["I found seats.", "found seat", "found tables", "found booths", "found spots", "found seats for everyone"]) {
      expect(parseArrivalText(body)?.state).toBe("seated");
    }
  });

  it("keeps found-person met and found-out unread", () => {
    expect(parseArrivalText("found Maya")?.state).toBe("met");
    expect(parseArrivalText("met Maya")?.state).toBe("met");
    expect(parseArrivalText("found everyone")?.state).toBe("met");
    expect(parseArrivalText("found seats, sitting with Maya")?.state).toBe("met");
    expect(parseArrivalText("found out")).toBeUndefined();
  });
});
