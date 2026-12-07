import { describe, expect, test } from "vitest";
import { shapeDelta } from "../src/shape.ts";
import type { ObsDelta, ObsMember } from "../src/types.ts";

function countsFeedText(names: string[], texts: string[]): string[] {
  const delta: ObsDelta = {
    version: 1,
    clock: { now: 0, start: 0, day: 0, playing: false, speed: 1, waitingForPlayer: false },
    feed: texts.map((text, i) => ({ seq: i + 1, t: 0, kind: "accept" as const, text })),
  };
  const members = names.map((name) => ({ name }) as unknown as ObsMember);
  return shapeDelta(delta, "counts", false, () => members).feed!.map((f) => f.text);
}

describe("counts view feed name masking", () => {
  test("masks names that start or end with a non-ASCII letter", () => {
    expect(
      countsFeedText(
        ["José Álvarez", "Álvaro Núñez", "Zoë Saldana"],
        ["José accepted the intro", "Álvaro Núñez joined", "Álvaro joined", "Zoë replied to the plan"],
      ),
    ).toEqual([
      "a member accepted the intro",
      "a member joined",
      "a member joined",
      "a member replied to the plan",
    ]);
  });

  test("still masks plain names and does not mask a longer word", () => {
    expect(
      countsFeedText(
        ["Maya Rose", "José Álvarez"],
        ["Maya Rose accepted the intro", "Mayaville is a place", "JoséLuis joined"],
      ),
    ).toEqual(["a member accepted the intro", "Mayaville is a place", "JoséLuis joined"]);
  });
});
