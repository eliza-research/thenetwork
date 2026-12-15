import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dismiss suggestions", () => {
  test("dismiss reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dismiss dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dismiss work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dismiss without a category opens nothing", () => {
    expect(participationCommand("dismiss my photos")).toBeUndefined();
    expect(participationCommand("dismiss sam")).toBeUndefined();
  });
});
