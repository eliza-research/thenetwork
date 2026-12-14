import { expect, test } from "vitest";
import { withDatabase } from "./lib.ts";

test("endpoint override parameters do not follow the database swap", () => {
  const url = new URL(withDatabase("postgres://u:p@db.example:5433/prod?dbname=prod&host=other.example&port=9999&hostaddr=10.0.0.9&service=svc&sslmode=require", "restore_drill"));
  expect(url.pathname).toBe("/restore_drill");
  expect(url.hostname).toBe("db.example");
  expect(url.port).toBe("5433");
  expect(url.searchParams.has("dbname")).toBe(false);
  expect(url.searchParams.has("host")).toBe(false);
  expect(url.searchParams.has("port")).toBe(false);
  expect(url.searchParams.has("hostaddr")).toBe(false);
  expect(url.searchParams.has("service")).toBe(false);
  expect(url.searchParams.get("sslmode")).toBe("require");
});

test("a plain server URL keeps its credentials and options", () => {
  const url = new URL(withDatabase("postgres://u:p@db.example/prod?sslmode=require&application_name=restore", "scratch"));
  expect(url.pathname).toBe("/scratch");
  expect(url.username).toBe("u");
  expect(url.searchParams.get("sslmode")).toBe("require");
  expect(url.searchParams.get("application_name")).toBe("restore");
});
