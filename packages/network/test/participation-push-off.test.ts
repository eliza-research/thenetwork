import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand push off suggestions", () => {
  test("push off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("push off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("push off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("push off without a category opens nothing", () => {
    expect(participationCommand("push off my photos")).toBeUndefined();
    expect(participationCommand("push off sam")).toBeUndefined();
  });
});
