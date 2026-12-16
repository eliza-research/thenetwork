import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand choke off suggestions", () => {
  test("choke off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("choke off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("choke off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("choke off without a category opens nothing", () => {
    expect(participationCommand("choke off my photos")).toBeUndefined();
    expect(participationCommand("choke off sam")).toBeUndefined();
  });
});
