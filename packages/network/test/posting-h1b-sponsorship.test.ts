import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`We're hiring a data analyst, $90k-$120k, remote, ${tail}`);

describe("H-1B sponsorship in a posting", () => {
  it("reads H-1B sponsorship offers like visa sponsorship offers", () => {
    expect(post("we offer H-1B sponsorship")?.sponsors).toBe(true);
    expect(post("we provide H1B sponsorship")?.sponsors).toBe(true);
    expect(post("we offer visa sponsorship")?.sponsors).toBe(true);
    expect(post("H-1B sponsorship available")?.sponsors).toBe(true);
  });

  it("reads H-1B sponsorship refusals as no sponsorship", () => {
    expect(post("we don't offer H-1B sponsorship")?.sponsors).toBe(false);
    expect(post("no H-1B sponsorship")?.sponsors).toBe(false);
    expect(post("H-1B sponsorship is not available")?.sponsors).toBe(false);
    expect(post("")?.sponsors).toBeUndefined();
  });
});
