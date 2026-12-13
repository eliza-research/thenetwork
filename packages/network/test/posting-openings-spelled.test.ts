import { expect, test } from "vitest";
import { missing, parsePosting, readPostingText } from "../src/jobs.ts";

// spec/postingPolicy.md, "A posting has between one and fifty openings": a stated count is
// recorded as stated, so a spelled compound must read whole and a count over the cap must
// ask for a correction instead of silently defaulting to one.
test("spelled opening counts past ten read whole", () => {
  const post = (count: string) => parsePosting(`We're hiring a data analyst, ${count} openings, $90k-$120k, remote`);
  expect(post("ten").openings).toBe(10);
  expect(post("eleven").openings).toBe(11);
  expect(post("twenty one").openings).toBe(21);
  expect(post("twenty-five").openings).toBe(25);
  expect(post("fifty").openings).toBe(50);
  expect(parsePosting("We're hiring twenty one baristas, $30k-$35k, onsite in Queens"))
    .toMatchObject({ title: "baristas", openings: 21 });
});

test("a spelled count over the cap asks for a correction", () => {
  for (const count of ["sixty", "one hundred"]) {
    const draft = parsePosting(`We're hiring a data analyst, ${count} openings, $90k-$120k, remote`);
    expect(missing(draft)).toContain("openings");
  }
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").openings).toBeUndefined();
});

test.each([
  ["one hundred and ten", 110],
  ["two hundred", 200],
  ["two hundred twelve", 212],
  ["three hundred and twenty-one", 321],
] as const)("asks for a correction without truncating %s", (words, openings) => {
  const ctx = { postings: [], newId: "job-1", storedPosting: () => undefined };
  const expected = { ready: false, draft: { title: "baristas", openings, asked: "openings" } };
  const labeled = readPostingText(`We're hiring baristas, ${words} openings, $35k-$40k, remote`, ctx);
  expect(labeled).toMatchObject(expected);
  expect(readPostingText(`We're hiring ${words} baristas, $35k-$40k, remote`, ctx)).toMatchObject(expected);
  const pending = { ...ctx, draft: labeled?.draft };
  expect(readPostingText(words, pending)).toMatchObject(expected);
  const corrected = readPostingText("twenty-one", pending);
  expect(corrected).toMatchObject({ ready: false, draft: { asked: "seniority", title: "baristas", openings: 21 } });
  expect(readPostingText("2", { ...ctx, draft: corrected?.draft })).toMatchObject({
    ready: true, draft: { title: "baristas", openings: 21, seniority: 2 },
  });
});
