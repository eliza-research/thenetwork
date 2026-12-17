import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand button off suggestions", () => {
  test("button off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("button off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("button off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("button off without a category opens nothing", () => {
    expect(participationCommand("button off my photos")).toBeUndefined();
    expect(participationCommand("button off sam")).toBeUndefined();
  });
});
