import { describe, expect, test } from "vitest";
import { greenhouseJob } from "../src/services/jobs-wire.ts";

describe("mock-greenhouse-html-escape", () => {
  test("mock-greenhouse-html-escape", () => {
    const job = greenhouseJob({ id: "job-1", title: "t", location: "NYC", team: "eng", description: "</p><script>alert(1)</script>", url: "http://x.test", postedAtMs: 0, company: "c" }, true, 0);
    expect(job.content).not.toContain("<script>");
  });
});
