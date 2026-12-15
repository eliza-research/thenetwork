import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand discard suggestions", () => {
  test("discard reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("discard dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("discard work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("discard without a category opens nothing", () => {
    expect(participationCommand("discard my photos")).toBeUndefined();
    expect(participationCommand("discard sam")).toBeUndefined();
  });
});
