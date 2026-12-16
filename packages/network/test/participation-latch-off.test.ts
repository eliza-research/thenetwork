import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand latch off suggestions", () => {
  test("latch off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("latch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("latch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("latch off without a category opens nothing", () => {
    expect(participationCommand("latch off my photos")).toBeUndefined();
    expect(participationCommand("latch off sam")).toBeUndefined();
  });
});
