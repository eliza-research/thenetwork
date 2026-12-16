import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand choke suggestions", () => {
  test("choke reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("choke dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("choke work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("choke without a category opens nothing", () => {
    expect(participationCommand("choke my photos")).toBeUndefined();
    expect(participationCommand("choke sam")).toBeUndefined();
  });
});
