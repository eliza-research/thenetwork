#!/usr/bin/env node
// Works on the current directory: ./tokens.json and ./design.md in, ./generated/{tokens,theme}.css out.
import { readFileSync } from "node:fs"
import { writeWhole } from "../run.ts"
import { buildTokenProject, checkTokenProject, loadTokens } from "./project.ts"
import { applyChanges } from "./tokens.ts"

const read = (file: string) => readFileSync(file, "utf8")
const directory = process.cwd()
const [command, ...rest] = process.argv.slice(2)
const usage = "usage: cli.ts build | check | apply <changes.json> [--write]"
const file = rest.find((word) => !word.startsWith("--"))
const write = rest.includes("--write")
// Anything the usage line does not name is a mistake, not an argument to ignore:
// `build --check` used to rewrite the generated files, and `apply a.json b.json --write`
// applied a.json and silently dropped b.json.
const understood = command === "apply"
  ? file !== undefined
    && rest.every((word) => word === file || word === "--write")
    && rest.filter((word) => word === file).length === 1
    && rest.filter((word) => word === "--write").length <= 1
  : rest.length === 0
try {
  if (!understood) throw new Error(usage)
  if (command === "build") buildTokenProject(directory)
  else if (command === "check") {
    const issues = checkTokenProject(directory)
    if (issues.length) throw new Error(issues.join("\n"))
  } else if (command === "apply" && file) {
    const { tokens, diff } = applyChanges(loadTokens(directory), JSON.parse(read(file)))
    console.log(diff)
    if (write) {
      writeWhole("tokens.json", `${JSON.stringify(tokens, null, 2)}\n`)
      buildTokenProject(directory, tokens)
    } else console.log("Not written. Pass --write to apply.")
  } else throw new Error(usage)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
