import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand close down suggestions", () => {
  test("close down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("close down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("close down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("close down without a category opens nothing", () => {
    expect(participationCommand("close down my photos")).toBeUndefined();
    expect(participationCommand("close down sam")).toBeUndefined();
  });
});
