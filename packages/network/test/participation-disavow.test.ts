import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand disavow suggestions", () => {
  test("disavow reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disavow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disavow work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("disavow without a category opens nothing", () => {
    expect(participationCommand("disavow my photos")).toBeUndefined();
    expect(participationCommand("disavow sam")).toBeUndefined();
  });
});
