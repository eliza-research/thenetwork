import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deafen off suggestions", () => {
  test("deafen off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deafen off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deafen off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deafen off without a category opens nothing", () => {
    expect(participationCommand("deafen off my photos")).toBeUndefined();
    expect(participationCommand("deafen off sam")).toBeUndefined();
  });
});
