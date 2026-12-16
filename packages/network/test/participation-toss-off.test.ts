import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand toss off suggestions", () => {
  test("toss off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("toss off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("toss off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("toss off without a category opens nothing", () => {
    expect(participationCommand("toss off my photos")).toBeUndefined();
    expect(participationCommand("toss off sam")).toBeUndefined();
  });
});
