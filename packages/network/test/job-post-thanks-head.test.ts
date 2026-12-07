import { describe, expect, test } from "vitest";
import { isPostingCommand, readPostingText } from "../src/jobs.ts";
import { Mini } from "./mini.ts";

// peon-postings.integration.test.ts: "a leading please still reads a job
// posting command". A thanks-headed form of the same start text is the same
// explicit command from the manager (spec/postingPolicy.md: only the
// manager's own text starts a job posting).
describe("job post thanks head", () => {
  test("a thanks-headed job post text is a posting command", () => {
    for (const text of [
      "thanks, post a new job",
      "thanks so much, create a job for a barista",
      "thank you, we're hiring a barista $20/hr",
      "thanks a lot, post a job for a barista",
    ]) {
      expect(isPostingCommand(text), text).toBe(true);
      const step = readPostingText(text, { postings: [], newId: "job-new", storedPosting: () => undefined });
      expect(step, text).toBeDefined();
      expect(step?.draft?.id, text).toBe("job-new");
    }
    for (const text of [
      "thanks, update my barista job post",
      "thanks, update the pay on my barista job post",
      "Thanks, hiring a data analyst, $90k-$120k, remote",
    ]) {
      expect(isPostingCommand(text), text).toBe(true);
    }
    for (const text of [
      "thanks for posting a job",
      "thanks, don't post a new job",
      "she said thanks, post a new job",
      "no thanks, post a new job",
      "thanks, post a new job?",
      "thanks, how do I post a new job",
    ]) {
      expect(isPostingCommand(text), text).toBe(false);
    }
  });

  test("a thanks-headed start text starts the posting draft in the thread", async () => {
    const w = new Mini(
      [{ id: "mgr", name: "Morgan Lee", age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["sql"] }],
      { plans: false, hooks: { postings: true } },
    );
    await w.onboard("mgr");
    await w.say("mgr", "thanks, post a new job");
    expect(w.log("posting_read_back")).toHaveLength(1);
    expect(w.to("mgr").at(-1)?.body).toMatch(/title/i);
  });
});
