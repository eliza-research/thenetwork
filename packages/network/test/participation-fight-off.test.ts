import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fight off suggestions", () => {
  test("fight off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fight off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fight off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fight off without a category opens nothing", () => {
    expect(participationCommand("fight off my photos")).toBeUndefined();
    expect(participationCommand("fight off sam")).toBeUndefined();
  });
});
