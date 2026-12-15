import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand smother suggestions", () => {
  test("smother reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("smother dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("smother work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("smother without a category opens nothing", () => {
    expect(participationCommand("smother my photos")).toBeUndefined();
    expect(participationCommand("smother sam")).toBeUndefined();
  });
});
