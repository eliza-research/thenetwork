import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cork off suggestions", () => {
  test("cork off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cork off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cork off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cork off without a category opens nothing", () => {
    expect(participationCommand("cork off my photos")).toBeUndefined();
    expect(participationCommand("cork off sam")).toBeUndefined();
  });
});
