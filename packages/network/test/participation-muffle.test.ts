import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand muffle suggestions", () => {
  test("muffle reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muffle dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muffle work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("muffle without a category opens nothing", () => {
    expect(participationCommand("muffle my photos")).toBeUndefined();
    expect(participationCommand("muffle sam")).toBeUndefined();
  });
});
