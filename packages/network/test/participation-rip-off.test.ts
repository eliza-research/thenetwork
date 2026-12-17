import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rip off suggestions", () => {
  test("rip off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rip off without a category opens nothing", () => {
    expect(participationCommand("rip off my photos")).toBeUndefined();
    expect(participationCommand("rip off sam")).toBeUndefined();
  });
});
