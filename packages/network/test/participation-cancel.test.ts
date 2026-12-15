import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cancel suggestions", () => {
  test("cancel reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cancel dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cancel work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cancel without a category opens nothing", () => {
    expect(participationCommand("cancel my photos")).toBeUndefined();
    expect(participationCommand("cancel sam")).toBeUndefined();
  });
});
