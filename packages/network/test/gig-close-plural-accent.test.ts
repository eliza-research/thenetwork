import { describe, expect, test } from "vitest";
import { pickGigToClose, type GigPosting } from "../src/gigs.ts";

const gig = (title: string) => ({ title }) as unknown as GigPosting;

describe("pickGigToClose forms", () => {
  test("plural and accented names match the title", () => {
    expect(pickGigToClose("movers", [gig("Mover needed Saturday")])?.title).toBe("Mover needed Saturday");
    expect(pickGigToClose("café helper", [gig("Cafe helper")])?.title).toBe("Cafe helper");
    expect(pickGigToClose("plumber", [gig("Mover needed Saturday")])).toBeUndefined();
  });
});
