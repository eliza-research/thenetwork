import { describe, expect, test } from "vitest";
import { greenhouseJob } from "../src/services/jobs-wire.ts";

const job = (postedAtMs: number) => ({
  id: "job-42", title: "Engineer", location: "NYC", team: "Core",
  description: "Build", url: "https://example.com/jobs/42", postedAtMs, company: "Acme",
});

describe("greenhouseJob posted time", () => {
  test("an unreadable posted time lists at the epoch instead of throwing", () => {
    for (const bad of [NaN, Infinity, -Infinity, -5, 1e20]) {
      const listed = greenhouseJob(job(bad), false, 0);
      expect(listed.updated_at).toBe("1970-01-01T00:00:00.000Z");
      expect(listed.first_published).toBe("1970-01-01T00:00:00.000Z");
      expect(listed.id).toBe(42);
    }
  });

  test("a readable posted time is kept", () => {
    expect(greenhouseJob(job(1_700_000_000_000), false, 0).updated_at).toBe("2023-11-14T22:13:20.000Z");
    expect(greenhouseJob(job(0), false, 0).updated_at).toBe("1970-01-01T00:00:00.000Z");
  });
});
