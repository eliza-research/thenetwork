import { describe, expect, test } from "vitest";
import { isQuarantinedHost, validateExternalUrl } from "../src/externalRecs.ts";

describe("quarantined domains cover their subdomains", () => {
  test("quarantining a domain also quarantines its www and deeper subdomains", () => {
    const quarantined = new Set(["meetup.com"]);
    expect(isQuarantinedHost("meetup.com", quarantined)).toBe(true);
    expect(isQuarantinedHost("www.meetup.com", quarantined)).toBe(true);
    expect(isQuarantinedHost("events.www.meetup.com", quarantined)).toBe(true);
    expect(validateExternalUrl("https://www.meetup.com/nyc-books/events/101/", quarantined)).toBeNull();
  });

  test("a lookalike host that merely ends with the same letters is not quarantined", () => {
    const quarantined = new Set(["meetup.com"]);
    expect(isQuarantinedHost("evilmeetup.com", quarantined)).toBe(false);
    expect(isQuarantinedHost("meetup.com.evil.example", quarantined)).toBe(false);
    expect(validateExternalUrl("https://www.meetup.com/nyc-books/events/101/", new Set(["eetup.com"]))).not.toBeNull();
  });
});
