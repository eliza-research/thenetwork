// Register each installed provider suite under its own Vitest scope. This
// keeps its setup and reset hooks local while testing the exact pinned code.
import { readdirSync } from "node:fs";
import { describe } from "vitest";

const directory = new URL("./test/", import.meta.resolve("@vibestack/thenetwork"));
const suites = readdirSync(directory).filter(name => name.endsWith(".test.ts")).sort();
if (!suites.length) throw new Error("The shared provider has no contract suites");
for (const name of suites) {
  describe(name, async () => {
    await import(new URL(name, directory).href);
  });
}
