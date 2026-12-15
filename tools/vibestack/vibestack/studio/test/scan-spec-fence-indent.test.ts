import { describe, expect, test } from "vitest";
import { scanSpec } from "../../scan.ts";

describe("scanSpec fence indentation", () => {
  test("a fence quoted in an indented code block does not swallow the next story", () => {
    const spec = [
      "## Story: A",
      "",
      "Open a quint block like this:",
      "",
      "    ```quint",
      "    val x = 1",
      "",
      "## Story: B",
      "",
      "```quint",
      "val y = 2",
      "```",
    ].join("\n");
    expect(scanSpec(spec).map((line) => line.kind)).toEqual([
      "story", "prose", "prose", "prose", "prose", "prose", "prose",
      "story", "prose", "open quint", "quint", "close",
    ]);
  });

  test("a tab-indented fence is an indented code block, not a fence", () => {
    expect(scanSpec("\t```quint\n## Story: C").map((line) => line.kind)).toEqual(["prose", "story"]);
  });

  test("a fence indented up to three spaces still opens and closes", () => {
    expect(scanSpec("  ```quint\nval z = 3\n   ```").map((line) => line.kind)).toEqual([
      "open quint", "quint", "close",
    ]);
  });
});
