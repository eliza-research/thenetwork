import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crush suggestions", () => {
  test("crush reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("crush dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("crush work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("crush without a category opens nothing", () => {
    expect(participationCommand("crush my photos")).toBeUndefined();
    expect(participationCommand("crush sam")).toBeUndefined();
  });
});
