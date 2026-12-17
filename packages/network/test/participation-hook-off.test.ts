import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hook off suggestions", () => {
  test("hook off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hook off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hook off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hook off without a category opens nothing", () => {
    expect(participationCommand("hook off my photos")).toBeUndefined();
    expect(participationCommand("hook off sam")).toBeUndefined();
  });
});
