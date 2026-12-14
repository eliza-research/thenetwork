import { describe, expect, test } from "vitest";
import { migrationChecksum } from "../migrate.ts";

describe("db-checksum-crlf", () => {
  test("db-checksum-crlf", () => {
    expect(migrationChecksum("create table t (id int);\r\n")).toBe(migrationChecksum("create table t (id int);\n"));
    expect(migrationChecksum("create table t (id int);\n")).not.toBe(migrationChecksum("create table u (id int);\n"));
  });
});
