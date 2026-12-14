import { describe, expect, test } from "vitest";
import { edgeId } from "../src/store.ts";

describe("edgeId separator collisions", () => {
  test("moving the separator between the two members names a different edge", () => {
    expect(edgeId("knows", "a|b", "c")).not.toBe(edgeId("knows", "a", "b|c"));
    expect(edgeId("sent", "a>b", "c")).not.toBe(edgeId("sent", "a", "b>c"));
    expect(edgeId("knows", "a:b", "c")).not.toBe(edgeId("knows:a", "b", "c"));
  });

  test("plain ids and symmetric order keep their edge id", () => {
    expect(edgeId("knows", "alice", "bob")).toBe("knows:alice|bob");
    expect(edgeId("knows", "bob", "alice")).toBe("knows:alice|bob");
    expect(edgeId("sent", "alice", "bob")).toBe("sent:alice>bob");
    expect(edgeId("sent", "bob", "alice")).toBe("sent:bob>alice");
  });
});
