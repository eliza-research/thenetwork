import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand beat off suggestions", () => {
  test("beat off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("beat off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("beat off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("beat off without a category opens nothing", () => {
    expect(participationCommand("beat off my photos")).toBeUndefined();
    expect(participationCommand("beat off sam")).toBeUndefined();
  });
});
