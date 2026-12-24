import { describe, expect, test } from "vitest";
import { directedTagAffinityPm, extractTagsDeterministic } from "../src/tags/index.ts";

function polarityOf(text: string, lane: "Exchange" | "Hire", tagId: string) {
  return extractTagsDeterministic(text, { lane, isMinor: false }).tags.find(t => t.tagId === tagId)?.polarity;
}

describe("hiring polarity", () => {
  test("hiring a service provider seeks the service, like needing one", () => {
    expect(polarityOf("I am hiring a plumber", "Exchange", "service_type:plumbing")).toBe("seeks");
    expect(polarityOf("Hiring a dog walker for weekends", "Exchange", "service_type:dog_walking")).toBe("seeks");
    expect(polarityOf("I need a plumber", "Exchange", "service_type:plumbing")).toBe("seeks");
  });

  test("being the provider still offers, and hiring for a role still offers the role", () => {
    expect(polarityOf("I am a plumber", "Exchange", "service_type:plumbing")).toBe("offers");
    expect(polarityOf("We are hiring full time staff", "Hire", "job_type:full_time")).toBe("offers");
  });

  test("an explicit offer wins over the hiring heuristic", () => {
    expect(polarityOf("hiring manager offering plumbing", "Exchange", "service_type:plumbing")).toBe("offers");
    expect(polarityOf("hiring team available for plumbing", "Exchange", "service_type:plumbing")).toBe("offers");
    expect(polarityOf("I am hiring a plumber", "Exchange", "service_type:plumbing")).toBe("seeks");
  });

  test("a member hiring a plumber matches a plumber, not another seeker", () => {
    const hirer = extractTagsDeterministic("I am hiring a plumber", { lane: "Exchange", isMinor: false }).tags;
    const plumber = extractTagsDeterministic("I am a plumber", { lane: "Exchange", isMinor: false }).tags;
    const seeker = extractTagsDeterministic("I need a plumber", { lane: "Exchange", isMinor: false }).tags;
    expect(directedTagAffinityPm(hirer, plumber, undefined, "Exchange").scorePm).toBe(1000);
    expect(directedTagAffinityPm(hirer, seeker, undefined, "Exchange").scorePm).toBe(0);
  });
});
