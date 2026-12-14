import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deactivate", () => {
  test("deactivate turns a category off like disable and turn off", () => {
    expect(participationCommand("disable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deactivate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deactivate work suggestions")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deactivating something else or a refusal is not a category command", () => {
    expect(participationCommand("deactivate my phone")).toBeUndefined();
    expect(participationCommand("don't deactivate dating suggestions")).toBeUndefined();
  });
});
