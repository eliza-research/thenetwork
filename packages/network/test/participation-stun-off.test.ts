import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stun off suggestions", () => {
  test("stun off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stun off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stun off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("stun off without a category opens nothing", () => {
    expect(participationCommand("stun off my photos")).toBeUndefined();
    expect(participationCommand("stun off sam")).toBeUndefined();
  });
});
