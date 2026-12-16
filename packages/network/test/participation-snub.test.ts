import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand snub suggestions", () => {
  test("snub reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("snub dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("snub work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("snub without a category opens nothing", () => {
    expect(participationCommand("snub my photos")).toBeUndefined();
    expect(participationCommand("snub sam")).toBeUndefined();
  });
});
