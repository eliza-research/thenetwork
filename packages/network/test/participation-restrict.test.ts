import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand restrict suggestions", () => {
  test("restrict reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("restrict dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("restrict work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("restrict without a category opens nothing", () => {
    expect(participationCommand("restrict my photos")).toBeUndefined();
    expect(participationCommand("restrict sam")).toBeUndefined();
  });
});
