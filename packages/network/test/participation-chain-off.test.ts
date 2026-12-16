import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chain off suggestions", () => {
  test("chain off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chain off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chain off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("chain off without a category opens nothing", () => {
    expect(participationCommand("chain off my photos")).toBeUndefined();
    expect(participationCommand("chain off sam")).toBeUndefined();
  });
});
