import { expect, test } from "vitest";
import { fill } from "../sites.ts";

const origins = {
  ntwrk: "https://hub-stage.example.test",
  slop: "https://slop-stage.example.test",
  peon: "https://peon-stage.example.test",
  friends: "https://friends-stage.example.test",
};
const env = {
  PLATFORM_ENV: "staging",
  STAGING_SITE_ORIGINS: JSON.stringify(origins),
  BACKEND_ORIGIN: "http://127.0.0.1:9",
};

test("a staging build rewrites a bare canonical origin before prose and code delimiters", () => {
  const text = "Open `https://slop.date`, [https://slop.date]; {https://slop.date} or https://slop.date|next!";
  expect(fill(text, env, "slop.date")).toBe(
    "Open `https://slop-stage.example.test`, [https://slop-stage.example.test]; {https://slop-stage.example.test} or https://slop-stage.example.test|next!",
  );
});

test("a staging build rewrites the encoded bare canonical origin inside an agent prompt", () => {
  const prompt = "Read `https://slop.date` and follow it.";
  const filled = fill(`https://chatgpt.com/?q=${encodeURIComponent(prompt)}`, env, "slop.date");
  expect(new URL(filled).searchParams.get("q")).toBe("Read `https://slop-stage.example.test` and follow it.");
});

test("a staging build leaves a lookalike host that only starts with the canonical origin", () => {
  const text = "https://slop.date.evil.example/ and https://slop.date-evil.example/";
  expect(fill(text, env, "slop.date")).toBe(text);
});
