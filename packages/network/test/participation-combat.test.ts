import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand combat suggestions", () => {
  test("combat reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("combat dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("combat work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("combat without a category opens nothing", () => {
    expect(participationCommand("combat my photos")).toBeUndefined();
    expect(participationCommand("combat sam")).toBeUndefined();
  });
});
