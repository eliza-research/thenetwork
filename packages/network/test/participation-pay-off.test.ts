import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pay off suggestions", () => {
  test("pay off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pay off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pay off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pay off without a category opens nothing", () => {
    expect(participationCommand("pay off my photos")).toBeUndefined();
    expect(participationCommand("pay off sam")).toBeUndefined();
  });
});
