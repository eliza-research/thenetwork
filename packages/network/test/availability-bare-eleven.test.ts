import { describe, expect, it } from "vitest";
import { availabilityTags } from "../src/classify.ts";

describe("bare 11 in availability clock cues", () => {
  it("reads bare 11 as late morning, not 23:00, like a bare-hour reschedule", () => {
    expect(availabilityTags("free Saturday 11ish")).toEqual(["morning:Sat"]);
    expect(availabilityTags("free Saturday after 11")).toEqual(["morning:Sat"]);
    expect(availabilityTags("free Saturday at 11")).toEqual(["morning:Sat"]);
  });

  it("keeps bare 1-10 as evening and bare 12 as noon", () => {
    expect(availabilityTags("free Saturday 7ish")).toEqual(["evening:Sat"]);
    expect(availabilityTags("free Saturday after 10")).toEqual(["evening:Sat"]);
    expect(availabilityTags("free Saturday 12ish")).toEqual(["afternoon:Sat"]);
  });

  it("keeps explicit meridiems unchanged", () => {
    expect(availabilityTags("free Saturday after 11am")).toEqual(["morning:Sat"]);
    expect(availabilityTags("free Saturday after 11pm")).toEqual(["evening:Sat"]);
  });
});
