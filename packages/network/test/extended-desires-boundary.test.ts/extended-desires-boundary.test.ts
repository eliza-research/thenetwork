import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

test("an extended want read from a message opens a people request instead of crashing", async () => {
  const w = new Mini(
    [{ id: "a", name: "Alice Able", age: 30 }],
    {
      inlineJudge: holdEveryItem.inline,
      onboardingRequests: false,
      understand: async (body) =>
        body.includes("language exchange")
          ? { wants: ["language_tandem"], notWanted: [], interests: [], skills: [] }
          : { wants: [], notWanted: [], interests: [], skills: [] },
    },
  );
  await w.onboard("a");
  const result = await w.net.onInbound({
    id: "m-language-tandem",
    memberId: "a",
    body: "I want to practice weekly language exchange with a native speaker",
    ts: w.clock.now(),
    channel: "sms",
  });
  expect(result).toBe("handled");
  expect(w.net.requests).toHaveLength(1);
  expect(w.net.requests[0]).toMatchObject({
    kind: "people",
    desireId: "language_tandem",
    category: "hobby",
  });
  expect(
    w.net.memberList().find((member) => member.id === "a")?.learned.desires.has("language_tandem"),
  ).toBe(true);
});

test("a learned extended desire becomes an engine intent and a known profile", async () => {
  const w = new Mini(
    [
      { id: "a", name: "Alice Able", age: 30 },
      { id: "b", name: "Boris Bell", age: 32, skills: ["spanish_native"], shareable: true },
    ],
    { inlineJudge: holdEveryItem.inline, onboardingRequests: false },
  );
  const member = w.net.member("a");
  const peer = w.net.member("b");
  member.learned.desires.set("language_tandem", w.clock.now());
  (w.net as any).vouchedSkills.set(peer.id, new Set(["spanish_native"]));
  const intents = w.net
    .engineInput(w.clock.now())
    .intents.filter((intent) => intent.memberId === "a");
  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({
    objective: "practice weekly language exchange with a native speaker",
    category: "hobby",
  });
  const profiles = (w.net as any).knownProfiles();
  expect(profiles.get("a").desires.has("language_tandem")).toBe(true);
  expect(w.net.knownWantMet("a", ["b"], "hobby")).toBe(1);
  expect((w.net as any).askFit("a", "b", { desireId: "language_tandem", tags: [] }).fit).toBe(1);
});
