import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand strangle off suggestions", () => {
  test("strangle off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strangle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strangle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("strangle off without a category opens nothing", () => {
    expect(participationCommand("strangle off my photos")).toBeUndefined();
    expect(participationCommand("strangle off sam")).toBeUndefined();
  });
});
