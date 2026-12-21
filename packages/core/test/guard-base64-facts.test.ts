import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("LeakGuard base64 encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `the ${b64("divorce")} was final`,
    `the ${b64("divorce").replace(/=+$/, "")} was final`,
    `she is ${b64("pregnant")} now`,
    `the ${b64("cancer")} diagnosis`,
  ])("blocks a private-vocabulary word written base64-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "pregnant", "cancer"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written base64-encoded", () => {
    expect(findLeaks(`he is ${b64("sober")} now`, { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
    expect(findLeaks(`note: ${b64("Sam is sober")} ok`, { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    `update ${b64(FACT)} today`,
    `she is ${b64("going through a divorce")} lately`,
    `update ${b64(FACT).replace(/(.{8})/g, "$1 ")} today`,
    `update ${b64(FACT).replace(/(.{16})/g, "$1\n")} today`,
    `update ${Buffer.from(FACT, "utf8").toString("base64url")} today`,
    `update ${b64(b64(FACT))} today`,
    `update ${b64("going through a d%69vorce")} today`,
  ])("blocks a forbidden fact written base64-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks an exact string written base64-encoded", () => {
    expect(findLeaks(`ask ${b64("Maya Chen")} about it`, { exact: ["Maya Chen"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written base64-encoded", () => {
    expect(findLeaks(`token ${b64("CANARY_MAYA_PRIVATE_X7")} here`, { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test("still blocks a base64-encoded contact detail", () => {
    expect(findLeaks(`reach ${b64("sam@gmail.com")} please`).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    `say ${b64("hello world")} to her`,
    `say ${b64("hello")} there`,
    `notes ${b64("the meeting moved to friday")} attached`,
    `ask ${b64("Jordan Lee")} about it`,
    `note ${b64("Sam is happy")} ok`,
    "commit 9f2c41ab77e0d3f5a1b8c6d4e2f0a9b7c5d3e1f0a merged",
    "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhYmMiLCJuYW1lIjoiSm9obiBEb2UifQ.c2lnbmF0dXJl",
    "the committee reviewed the quarterly budget today",
    "the version2Final build and Base64Encoded flag shipped",
    "id abcdefab-cdef-abcd-efab-cdefabcdefab assigned",
    "she is feeling better and going for a walk through the park",
  ])("keeps ordinary base64-shaped text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober"], exact: ["Maya Chen"], privateVocab: ["divorce"], canaries: ["CANARY_MAYA_PRIVATE_X7"] })).toEqual([]);
  });
});
