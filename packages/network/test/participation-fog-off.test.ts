import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fog off suggestions", () => {
  test("fog off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fog off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fog off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fog off without a category opens nothing", () => {
    expect(participationCommand("fog off my photos")).toBeUndefined();
    expect(participationCommand("fog off sam")).toBeUndefined();
  });
});
