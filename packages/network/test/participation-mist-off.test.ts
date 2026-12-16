import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand mist off suggestions", () => {
  test("mist off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("mist off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("mist off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("mist off without a category opens nothing", () => {
    expect(participationCommand("mist off my photos")).toBeUndefined();
    expect(participationCommand("mist off sam")).toBeUndefined();
  });
});
