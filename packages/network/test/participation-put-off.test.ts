import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand put off suggestions", () => {
  test("put off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("put off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("put off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("put off without a category opens nothing", () => {
    expect(participationCommand("put off my photos")).toBeUndefined();
    expect(participationCommand("put off sam")).toBeUndefined();
  });
});
