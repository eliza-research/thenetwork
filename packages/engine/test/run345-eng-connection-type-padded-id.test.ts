import { describe, expect, test } from "vitest";
import { connectionTypeForObjective } from "../src/packs/network/taxonomy.ts";

describe("eng-connection-type-padded-id", () => {
  test("eng-connection-type-padded-id", () => {
    expect(connectionTypeForObjective(" Dating ")).toBe("dating");
    expect(connectionTypeForObjective("CHESS_GAMES")).toBe("craft_maker_guild");
    expect(connectionTypeForObjective("unknown_thing")).toBe("friendship");
  });
});
