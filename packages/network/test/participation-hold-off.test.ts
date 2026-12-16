import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hold off suggestions", () => {
  test("hold off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hold off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hold off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hold off without a category opens nothing", () => {
    expect(participationCommand("hold off my photos")).toBeUndefined();
    expect(participationCommand("hold off sam")).toBeUndefined();
  });
});
