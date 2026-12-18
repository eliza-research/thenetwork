#!/usr/bin/env node
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { link, pinProblems, prepare, required } from "./checkout.ts";

const args = process.argv.slice(2);

if (args.includes("--link")) {
  link();
} else if (args.includes("--ready")) {
  required();
} else if (args.includes("--pin")) {
  const problems = pinProblems({ offline: args.includes("--offline") });
  if (problems.length > 0) {
    for (const problem of problems) {
      process.stderr.write(`${problem}\n`);
    }
    process.exitCode = 1;
  } else {
    process.stdout.write("Pinned Eliza v4 checkout is valid.\n");
  }
} else {
  const at = await prepare();
  for (const spec of ["core/actionInput.md", "core/contexts.md", "core/contexts.proof.dfy", "core/roles.md", "kinds/agent.md"]) {
    const destination = join(at.repo, "packages/plugin-network/spec", spec);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(at.root, "spec", spec), destination);
  }
  process.stdout.write(`Pinned Eliza v4 (${at.commit.slice(0, 12)}) ready at ${at.root}\n`);
}
