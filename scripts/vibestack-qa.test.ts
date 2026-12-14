import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { planMonorepoQa, runMonorepoQaCommand } from "./vibestack-qa.ts";

test("story receipts require complete Vitest execution of every cited file", async () => {
  const root = mkdtempSync(join(tmpdir(), "network-qa-"));
  try {
    symlinkSync(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"), "junction");
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { "connector:css": "node --version" } }));
    mkdirSync(join(root, "spec"));
    mkdirSync(join(root, "test"));
    const cases = ["complete", "partial", "missing"];
    writeFileSync(join(root, "vitest.config.ts"), 'export default { test: { include: ["test/{complete,partial}.test.ts"], maxWorkers: 1 } }');
    for (const name of cases) {
      writeFileSync(join(root, "spec", name + ".md"), `# Evidence\n\n## Story: ${name}\n\n> Check execution.\n\n### Run it\n\nRun the check.\n`);
      const story = `spec/${name}.md, "Story: ${name}"`;
      writeFileSync(join(root, "test", name + ".test.ts"), `
        import { expect, test } from "vitest";
        test("setup", () => expect(1).toBe(1));
        test${name === "partial" ? ".skip" : ""}('${story}', () => expect(2).toBe(2));
      `);
    }
    const options = { all: true, branch: "develop" };
    expect(planMonorepoQa(root, options).stories.map(e => e.story.testFiles.length)).toEqual([1, 1, 1]);
    let output = "";
    const code = await runMonorepoQaCommand(["run", "--all", "--json", "--branch", options.branch], root, { stdout: text => { output += text; } });
    expect(JSON.parse(output).error).toBeUndefined();
    const statuses = planMonorepoQa(root, options).stories.map(e => [e.story.specName, e.status]);
    expect(Object.fromEntries(statuses)).toEqual({ complete: "cached", partial: "failed", missing: "failed" });
    expect(code).toBe(1);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 90_000);

test("a changed prototype or shared browser asset invalidates only the receipts that use it", async () => {
  const root = mkdtempSync(join(tmpdir(), "network-qa-prototype-"));
  try {
    symlinkSync(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"), "junction");
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { "connector:css": "node --version" } }));
    writeFileSync(join(root, "vitest.config.ts"), 'export default { test: { include: ["tests/qa/*.qa.test.ts"], maxWorkers: 1 } }');
    mkdirSync(join(root, "spec"));
    mkdirSync(join(root, "tests/qa"), { recursive: true });
    mkdirSync(join(root, "prototype/fonts"), { recursive: true });
    const member = "tests/qa/prototypes.qa.test.ts";
    const corp = "tests/qa/corporation-prototype.qa.test.ts";
    const shared = ["shared.js", "tokens.css", "fonts/host-grotesk.woff2"];
    const helper = 'export const directory = "prototype";';
    writeFileSync(join(root, "tests/qa/qa-helpers.ts"), helper);
    for (const asset of ["join.html", "corporation.html", ...shared]) writeFileSync(join(root, "prototype", asset), "ready");
    for (const [name, file, page] of [["join", member, "join.html"], ["corp", corp, "corporation.html"]] as const) {
      writeFileSync(join(root, "spec", name + ".md"), `# Evidence\n\n## Story: ${name}\n\n> Check the page.\n\n### Load it\n\nOpen the page.\n`);
      writeFileSync(join(root, file), `
        import { readFileSync } from "node:fs";
        import { expect, test } from "vitest";
        import { directory } from "./qa-helpers.ts";
        test('spec/${name}.md, "Story: ${name}"', () => {
          for (const path of ${JSON.stringify([page, ...shared])}) expect(readFileSync(directory + "/" + path, "utf8")).toBe("ready");
        });
      `);
    }
    const branch = "develop";
    const selected = () => planMonorepoQa(root, { changed: true, branch }).selectedTestFiles;
    expect(await runMonorepoQaCommand(["run", "--changed", "--json", "--branch", branch], root, { stdout: () => {} })).toBe(0);
    expect(selected()).toEqual([]);
    for (const [file, expected] of [["join.html", [member]], ["corporation.html", [corp]],
      ...shared.map(asset => [asset, [corp, member]] as const)] as const) {
      writeFileSync(join(root, "prototype", file), "changed");
      expect(selected(), file).toEqual(expected);
      writeFileSync(join(root, "prototype", file), "ready");
      expect(selected()).toEqual([]);
    }
    writeFileSync(join(root, "tests/qa/qa-helpers.ts"), helper.replace("prototype", "other"));
    expect(selected()).toEqual([corp, member]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 90_000);
