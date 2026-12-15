import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand write off suggestions", () => {
  test("write off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("write off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("write off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("write off without a category opens nothing", () => {
    expect(participationCommand("write off my photos")).toBeUndefined();
    expect(participationCommand("write off sam")).toBeUndefined();
  });
});
