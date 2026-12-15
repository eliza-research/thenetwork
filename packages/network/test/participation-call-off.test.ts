import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand call off suggestions", () => {
  test("call off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("call off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("call off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("call off without a category opens nothing", () => {
    expect(participationCommand("call off my photos")).toBeUndefined();
    expect(participationCommand("call off sam")).toBeUndefined();
  });
});
