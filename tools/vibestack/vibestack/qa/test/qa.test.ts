import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  attachQaProbes,
  clearQaCache,
  computeStoryFingerprint,
  createQaFingerprintMemo,
  defineStoryFlow,
  discoverStories,
  findStories,
  getChangedFiles,
  getCurrentBranch,
  OVERFLOW_CHECK_SCRIPT,
  planQa,
  QA_RECEIPTS_FILE,
  readQaReceipts,
  recordQaReceipt,
  runQaCommand,
  slugifyStory,
  writeEvidenceBundle,
  type QaConsoleMessageLike,
  type QaPageLike,
  type QaResponseLike,
} from "../index.ts";

const tempDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-test-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function initGitRepo(root: string): void {
  const run = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "qa-test@example.com"]);
  run(["config", "user.name", "QA Test"]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial"]);
}

function makeTwoStoryProject(): string {
  return makeProject({
    "package.json": JSON.stringify({ name: "qa-fixture", type: "module" }, null, 2),
    "spec/index.md": [
      "# Sample App",
      "",
      "## Domain",
      "",
      "### Shared counter",
      "",
      "```quint",
      "type Count = int",
      "```",
      "",
      "## Story: Create item",
      "",
      "A user creates a new item with a non-empty title.",
      "",
      "### Title must be non-empty",
      "",
      "Empty titles are rejected.",
      "",
      "```quint",
      'pure def canCreate(title: str): bool = title != ""',
      "```",
      "",
      "## Story: Delete item",
      "",
      "A user deletes an existing item by id.",
      "",
      "### Deleted items are removed",
      "",
      "Deleting removes the item from the list.",
      "",
      "```quint",
      "pure def canDelete(count: Count): bool = count > 0",
      "```",
      "",
      "## Story: Export report",
      "",
      "A user exports a report.",
      "",
    ].join("\n"),
    "src/helpers/format.ts": 'export const normalizeTitle = (s: string) => s.trim();\n',
    "src/create.ts": [
      '// spec/index.md, "Story: Create item"',
      'import { normalizeTitle } from "./helpers/format.js";',
      "export const createItem = (title: string) => normalizeTitle(title);",
      "",
    ].join("\n"),
    "src/delete.ts": [
      '// spec/index.md, "Deleted items are removed"',
      "export const deleteItem = (items: string[], id: string) => items.filter((item) => item !== id);",
      "",
    ].join("\n"),
    "test/create.test.ts": [
      '// spec/index.md, "Story: Create item"',
      'import { describe, expect, it } from "vitest";',
      'import { createItem } from "../src/create.ts";',
      'describe("create item", () => {',
      '  it("trims title", () => { expect(createItem("  hi  ")).toBe("hi"); });',
      "});",
      "",
    ].join("\n"),
    "test/delete.test.ts": [
      '// spec/index.md, "Story: Delete item"',
      'import { describe, expect, it } from "vitest";',
      'import { deleteItem } from "../src/delete.ts";',
      'describe("delete item", () => {',
      '  it("removes id", () => { expect(deleteItem(["a", "b"], "a")).toEqual(["b"]); });',
      "});",
      "",
    ].join("\n"),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("qa stories discovery", () => {
  it("extracts Story headings from spec/**/*.md and maps citing src/test/qa files", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "qa/create.flow.ts", '// spec/index.md, "Story: Create item"\nexport const flow = true;\n');

    const stories = discoverStories(root);
    expect(stories.map((s) => s.title)).toEqual([
      "Story: Create item",
      "Story: Delete item",
      "Story: Export report",
    ]);

    const createStory = stories[0];
    expect(createStory.id).toBe('spec/index.md, "Story: Create item"');
    expect(createStory.slug).toBe(slugifyStory("spec/index.md", "Story: Create item"));
    expect(createStory.rules.map((r) => r.key)).toEqual(["Story: Create item / Title must be non-empty"]);
    expect(createStory.srcFiles).toEqual(["src/create.ts"]);
    expect(createStory.testFiles).toEqual(["test/create.test.ts"]);
    expect(createStory.qaFiles).toEqual(["qa/create.flow.ts"]);
    expect(createStory.coverage).toBe("covered");

    // Rule-level citations map back to the parent story too.
    const deleteStory = stories[1];
    expect(deleteStory.srcFiles).toEqual(["src/delete.ts"]);
    expect(deleteStory.testFiles).toEqual(["test/delete.test.ts"]);
    expect(deleteStory.coverage).toBe("covered");

    // Stories with no test or QA citations are marked uncovered.
    const exportStory = stories[2];
    expect(exportStory.testFiles).toEqual([]);
    expect(exportStory.qaFiles).toEqual([]);
    expect(exportStory.coverage).toBe("uncovered");

    expect(findStories(stories, "Create item").map((s) => s.id)).toEqual([createStory.id]);
    expect(findStories(stories, createStory.slug).map((s) => s.id)).toEqual([createStory.id]);
  });

  it("supports monorepo owner packages under apps/<area>", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "mono-root", private: true }, null, 2),
      "spec/app/index.md": [
        "# App",
        "",
        "## Story: Greet visitor",
        "",
        "Visitor receives a greeting.",
        "",
      ].join("\n"),
      "apps/app/package.json": JSON.stringify({ name: "@repo/app", type: "module" }, null, 2),
      "apps/app/src/greet.ts": '// spec/app/index.md, "Story: Greet visitor"\nexport const greet = (n: string) => `Hi ${n}`;\n',
      "apps/app/test/greet.test.ts": '// spec/app/index.md, "Story: Greet visitor"\nexport const ok = true;\n',
    });

    const stories = discoverStories(root);
    expect(stories).toHaveLength(1);
    expect(stories[0].owner).toBe("apps/app");
    expect(stories[0].srcFiles).toEqual(["apps/app/src/greet.ts"]);
    expect(stories[0].testFiles).toEqual(["apps/app/test/greet.test.ts"]);
    expect(stories[0].coverage).toBe("covered");
  });
});

describe("qa caching and surgical invalidation", () => {
  it("marks new stories as new, caches after pass receipt, and invalidates ONLY affected stories", () => {
    const root = makeTwoStoryProject();
    const initialPlan = planQa(root, { changed: true });

    const byTitle = (plan: ReturnType<typeof planQa>, title: string) =>
      plan.stories.find((e) => e.story.title === title)!;

    expect(byTitle(initialPlan, "Story: Create item").status).toBe("new");
    expect(byTitle(initialPlan, "Story: Delete item").status).toBe("new");
    expect(byTitle(initialPlan, "Story: Export report").status).toBe("uncovered");
    expect(initialPlan.selectedStories.map((e) => e.story.title)).toEqual([
      "Story: Create item",
      "Story: Delete item",
    ]);

    // Record passing receipts for both covered stories.
    for (const entry of initialPlan.selectedStories) {
      recordQaReceipt(root, {
        storyId: entry.story.id,
        fingerprint: entry.fingerprint,
        status: "pass",
        testFiles: entry.story.testFiles,
        durationMs: 12,
      });
    }

    expect(fs.existsSync(path.join(root, QA_RECEIPTS_FILE))).toBe(true);
    const cachedPlan = planQa(root, { changed: true });
    expect(byTitle(cachedPlan, "Story: Create item").status).toBe("cached");
    expect(byTitle(cachedPlan, "Story: Delete item").status).toBe("cached");
    expect(cachedPlan.selectedStories).toEqual([]);
    expect(cachedPlan.selectedTestFiles).toEqual([]);

    // 1. Editing a citing src/ file invalidates ONLY "Story: Create item".
    writeFile(
      root,
      "src/create.ts",
      '// spec/index.md, "Story: Create item"\nimport { normalizeTitle } from "./helpers/format.js";\nexport const createItem = (title: string) => normalizeTitle(title).toUpperCase();\n',
    );
    const afterSrcEdit = planQa(root, { changed: true });
    expect(byTitle(afterSrcEdit, "Story: Create item").status).toBe("stale");
    expect(byTitle(afterSrcEdit, "Story: Delete item").status).toBe("cached");
    expect(afterSrcEdit.selectedStories.map((e) => e.story.title)).toEqual(["Story: Create item"]);

    // Re-cache "Story: Create item".
    recordQaReceipt(root, {
      storyId: byTitle(afterSrcEdit, "Story: Create item").story.id,
      fingerprint: byTitle(afterSrcEdit, "Story: Create item").fingerprint,
      status: "pass",
    });

    // 2. Editing an imported helper invalidates ONLY "Story: Create item".
    writeFile(root, "src/helpers/format.ts", "export const normalizeTitle = (s: string) => s.trim().replace(/\\s+/g, ' ');\n");
    const afterHelperEdit = planQa(root, { changed: true });
    expect(byTitle(afterHelperEdit, "Story: Create item").status).toBe("stale");
    expect(byTitle(afterHelperEdit, "Story: Delete item").status).toBe("cached");

    // Re-cache "Story: Create item".
    recordQaReceipt(root, {
      storyId: byTitle(afterHelperEdit, "Story: Create item").story.id,
      fingerprint: byTitle(afterHelperEdit, "Story: Create item").fingerprint,
      status: "pass",
    });

    // 3. Editing only "Story: Delete item"'s prose invalidates ONLY "Story: Delete item".
    const specPath = path.join(root, "spec/index.md");
    const updatedSpec = fs.readFileSync(specPath, "utf8").replace(
      "A user deletes an existing item by id.",
      "A user permanently deletes an existing item by id.",
    );
    fs.writeFileSync(specPath, updatedSpec, "utf8");
    const afterProseEdit = planQa(root, { changed: true });
    expect(byTitle(afterProseEdit, "Story: Create item").status).toBe("cached");
    expect(byTitle(afterProseEdit, "Story: Delete item").status).toBe("stale");

    // Re-cache "Story: Delete item".
    recordQaReceipt(root, {
      storyId: byTitle(afterProseEdit, "Story: Delete item").story.id,
      fingerprint: byTitle(afterProseEdit, "Story: Delete item").fingerprint,
      status: "pass",
    });

    // 4. Adding/editing emulators/manifest.json (`entries` schema from vibestack/emulate) & referenced emulator files invalidates stories.
    writeFile(root, "emulators/payments.ts", "export const mode = 'v1';\n");
    writeFile(
      root,
      "emulators/manifest.json",
      JSON.stringify({
        version: 1,
        entries: [{ service: "payments", files: ["emulators/payments.ts"], status: "unverified" }],
      }, null, 2),
    );
    const afterManifestAdd = planQa(root, { changed: true });
    expect(byTitle(afterManifestAdd, "Story: Create item").status).toBe("stale");
    expect(byTitle(afterManifestAdd, "Story: Delete item").status).toBe("stale");

    // Cache with manifest v1, then edit referenced emulator file -> stale again.
    for (const entry of afterManifestAdd.selectedStories) {
      recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
    }
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);

    writeFile(root, "emulators/payments.ts", "export const mode = 'v2';\n");
    const afterEmulatorEdit = planQa(root, { changed: true });
    expect(byTitle(afterEmulatorEdit, "Story: Create item").status).toBe("stale");

    // 5. Side-effect relative imports after external imports and .js -> .tsx/.vibe imports are tracked.
    writeFile(root, "src/helpers/setup.ts", "export const ready = 1;\n");
    writeFile(root, "src/helpers/widget.tsx", "export const widget = () => 'v1';\n");
    writeFile(
      root,
      "src/create.ts",
      [
        '// spec/index.md, "Story: Create item"',
        'import { describe } from "vitest";',
        'import "./helpers/setup.ts";',
        'import { widget } from "./helpers/widget.js";',
        'import { normalizeTitle } from "./helpers/format.js";',
        "export const createItem = (title: string) => `${normalizeTitle(title)}:${widget()}:${Boolean(describe)}`;",
        "",
      ].join("\n"),
    );
    const afterSideEffectWire = planQa(root, { changed: true });
    const wiredCreate = byTitle(afterSideEffectWire, "Story: Create item");
    expect(wiredCreate.closureFiles).toContain("src/helpers/setup.ts");
    expect(wiredCreate.closureFiles).toContain("src/helpers/widget.tsx");
    recordQaReceipt(root, { storyId: wiredCreate.story.id, fingerprint: wiredCreate.fingerprint, status: "pass" });
    writeFile(root, "src/helpers/setup.ts", "export const ready = 2;\n");
    expect(byTitle(planQa(root, { changed: true }), "Story: Create item").status).toBe("stale");
  });

  it("supports branch fallback to defaultBranch and tracks unmapped changed files in git repos", () => {
    const root = makeTwoStoryProject();
    initGitRepo(root);

    const stories = discoverStories(root);
    const createStory = stories.find((s) => s.title === "Story: Create item")!;
    const fp = computeStoryFingerprint(root, createStory).fingerprint;

    // Record passing receipt on default branch `main`.
    recordQaReceipt(root, { storyId: createStory.id, fingerprint: fp, status: "pass", branch: "main" });

    // Looking up on a feature branch falls back to `main` receipt when fingerprint matches.
    const featurePlan = planQa(root, { changed: true, branch: "feat/new-ui" });
    const createEntry = featurePlan.stories.find((e) => e.story.id === createStory.id)!;
    expect(createEntry.status).toBe("cached");
    expect(createEntry.receipt?.branch).toBe("main");

    // Adding an untracked file without story citations appears in unmappedChangedFiles.
    writeFile(root, "src/orphan.ts", "export const orphan = 42;\n");
    expect(getChangedFiles(root)).toContain("src/orphan.ts");
    const withOrphan = planQa(root, { changed: true });
    expect(withOrphan.unmappedChangedFiles).toContain("src/orphan.ts");

    // Non-git directory returns empty changed files cleanly.
    const nonGit = makeProject({ "package.json": "{}" });
    expect(getChangedFiles(nonGit)).toEqual([]);
  });

  it("produces bit-for-bit identical fingerprints with shared QaFingerprintMemo vs standalone calls", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "emulators/billing.ts", "export const ok = true;\n");
    writeFile(
      root,
      "emulators/manifest.json",
      JSON.stringify({ version: 1, entries: [{ service: "billing", files: ["emulators/billing.ts"], status: "unverified" }] }),
    );

    const stories = discoverStories(root);
    const memo = createQaFingerprintMemo();
    for (const story of stories) {
      const memoized = computeStoryFingerprint(root, story, { memo });
      const fresh = computeStoryFingerprint(root, story);
      expect(memoized).toEqual(fresh);
    }
    expect(memo.fileDigests.size).toBeGreaterThan(0);
    expect(memo.directImports.size).toBeGreaterThan(0);
    expect(memo.closures.size).toBeGreaterThan(0);
    expect(memo.emulators.size).toBe(1);
  });
});

describe("qa evidence probes, redaction, and story flow descriptors", () => {
  it("captures console errors, page errors, HTTP 5xx, overflow, ARIA, emulator requests, and redacts secrets", async () => {
    const root = makeProject({ "package.json": "{}" });

    // Start a tiny local HTTP server implementing `/__control/requests`.
    const server = http.createServer((req, res) => {
      if (req.url === "/__control/requests") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          requests: [
            {
              method: "POST",
              path: "/v1/charges",
              headers: { authorization: "Bearer sk_live_secret1234567890", "x-request-id": "req-1" },
              body: {
                apiKey: "raw_camel_api_key",
                accessToken: "raw_access_token",
                clientSecret: "raw_client_secret",
                privateKey: "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBg\n-----END PRIVATE KEY-----",
                wsUrl: "wss://admin:ws_pass_123@stream.example.com/live?token=ws_tok_999#access_token=frag_tok",
                note: "Basic dXNlcjpwYXNzMTIz AKIAIOSFODNN7EXAMPLE github_pat_11ABCDEFGH012345678901 whsec_1234567890abcdef",
              },
            },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    try {
      const listeners = new Map<string, Set<(...args: any[]) => void>>();
      const mockPage: QaPageLike = {
        url: () => "http://localhost:5173/dashboard?token=supersecret123&view=main",
        on(event, listener) {
          let set = listeners.get(event);
          if (!set) listeners.set(event, set = new Set());
          set.add(listener);
        },
        off(event, listener) {
          listeners.get(event)?.delete(listener);
        },
        evaluate<R>(script: string | ((...args: any[]) => R)): Promise<R> {
          expect(script).toBe(OVERFLOW_CHECK_SCRIPT);
          return Promise.resolve([{ kind: "element-overflow", selector: ".banner", overflowPx: 24 }] as R);
        },
        locator() {
          return {
            ariaSnapshot() {
              return Promise.resolve('- heading "Dashboard" [level=1]');
            },
          };
        },
      };

      const emit = (event: string, arg: unknown) => {
        for (const fn of listeners.get(event) ?? []) fn(arg);
      };

      const probes = attachQaProbes(mockPage);

      const consoleErr: QaConsoleMessageLike = {
        type: () => "error",
        text: () => "Auth failed with Bearer sk_test_abcdefghijklmno",
        location: () => ({ url: "http://localhost:5173/app.js", lineNumber: 12 }),
      };
      const consoleInfo: QaConsoleMessageLike = {
        type: () => "log",
        text: () => "benign log",
      };
      const failedRes: QaResponseLike = {
        url: () => "http://localhost:5173/api/items?api_key=my_secret_key",
        status: () => 500,
        statusText: () => "Internal Server Error",
        request: () => ({ method: () => "POST", resourceType: () => "fetch" }),
      };
      const okRes: QaResponseLike = {
        url: () => "http://localhost:5173/api/health",
        status: () => 200,
      };

      emit("console", consoleInfo);
      emit("console", consoleErr);
      emit("pageerror", new Error("Uncaught TypeError: boom"));
      emit("response", okRes);
      emit("response", failedRes);

      const bundle = await probes.collect({
        storyId: 'spec/index.md, "Story: Create item"',
        checkOverflow: true,
        captureAriaSnapshot: true,
        emulatorOrigins: [origin],
      });

      expect(bundle.status).toBe("fail");
      expect(bundle.url).not.toContain("supersecret123");
      expect(bundle.url).toContain("token=[REDACTED]");
      expect(bundle.consoleErrors).toHaveLength(1);
      expect(bundle.consoleErrors[0].text).not.toContain("sk_test_abcdefghijklmno");
      expect(bundle.pageErrors).toHaveLength(1);
      expect(bundle.pageErrors[0]).toContain("Uncaught TypeError: boom");
      expect(bundle.failedRequests).toHaveLength(1);
      expect(bundle.failedRequests[0].status).toBe(500);
      expect(bundle.failedRequests[0].url).not.toContain("my_secret_key");
      expect(bundle.overflowFindings).toHaveLength(1);
      expect(bundle.ariaSnapshot).toContain('heading "Dashboard"');
      expect(bundle.emulatorRequests).toHaveLength(1);

      const written = writeEvidenceBundle(root, "../../escape/attempt", bundle);
      expect(written.evidenceDir.startsWith(path.join(path.resolve(root), ".cache", "qa", "evidence"))).toBe(true);
      expect(fs.existsSync(written.summaryPath)).toBe(true);
      const rawDisk = fs.readFileSync(written.summaryPath, "utf8");
      for (const secret of [
        "sk_live_secret1234567890",
        "sk_test_abcdefghijklmno",
        "supersecret123",
        "my_secret_key",
        "raw_camel_api_key",
        "raw_access_token",
        "raw_client_secret",
        "MIIBVQIBADANBg",
        "admin:ws_pass_123",
        "ws_tok_999",
        "frag_tok",
        "dXNlcjpwYXNzMTIz",
        "AKIAIOSFODNN7EXAMPLE",
        "github_pat_11ABCDEFGH012345678901",
        "whsec_1234567890abcdef",
      ]) {
        expect(rawDisk).not.toContain(secret);
      }
      expect(rawDisk).toContain("[REDACTED]");

      // Detach stops collecting further events.
      probes.detach();
      emit("pageerror", new Error("after detach"));
      expect(probes.pageErrors).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates defineStoryFlow descriptors", () => {
    const flow = defineStoryFlow({
      id: "create-item",
      title: "Create item end to end",
      stories: ['spec/index.md, "Story: Create item"'],
      run: () => {},
    });
    expect(flow.id).toBe("create-item");
    expect(flow.stories).toEqual(['spec/index.md, "Story: Create item"']);

    expect(() => defineStoryFlow({
      id: "",
      title: "bad",
      stories: ['spec/index.md, "Story: Create item"'],
      run: () => {},
    })).toThrow(/flow\.id/);
  });
});

describe("qa CLI commands", () => {
  const invoke = async (args: string[], root: string) => {
    let stdout = "";
    let stderr = "";
    const code = await runQaCommand(args, root, {
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    return { code, stdout, stderr };
  };

  it("supports plan, status, record, clean, and cached run with --json", async () => {
    const root = makeTwoStoryProject();

    // plan --json
    const planRes = await invoke(["plan", "--changed", "--json"], root);
    expect(planRes.code).toBe(0);
    const planJson = JSON.parse(planRes.stdout);
    expect(planJson.ok).toBe(true);
    expect(planJson.summary.total).toBe(3);
    expect(planJson.summary.new).toBe(2);
    expect(planJson.summary.uncovered).toBe(1);

    // status --json
    const statusRes = await invoke(["status", "--json"], root);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.coverage).toEqual({ covered: 2, uncovered: 1, total: 3 });

    // record --story ... --status pass --json
    const recRes = await invoke(
      ["record", "--story", "Export report", "--status", "pass", "--note", "verified manually", "--json"],
      root,
    );
    expect(recRes.code).toBe(0);
    const recJson = JSON.parse(recRes.stdout);
    expect(recJson.receipt.status).toBe("pass");
    expect(recJson.receipt.note).toBe("verified manually");

    // run --changed --json runs Vitest on the two new stories and records pass receipts
    const firstRun = await invoke(["run", "--changed", "--json"], root);
    expect(firstRun.code).toBe(0);
    const firstJson = JSON.parse(firstRun.stdout);
    expect(firstJson.ok).toBe(true);
    expect(firstJson.skipped).toBe(false);
    expect(firstJson.ranTestFiles).toEqual(["test/create.test.ts", "test/delete.test.ts"]);
    expect(firstJson.recorded).toHaveLength(2);
    expect(firstJson.recorded.every((r: { status: string }) => r.status === "pass")).toBe(true);

    // Second run --changed --json skips Vitest completely because all stories are cached!
    const started = performance.now();
    const cachedRun = await invoke(["run", "--changed", "--json"], root);
    const elapsedMs = performance.now() - started;
    expect(cachedRun.code).toBe(0);
    const cachedJson = JSON.parse(cachedRun.stdout);
    expect(cachedJson.ok).toBe(true);
    expect(cachedJson.skipped).toBe(true);
    expect(cachedJson.ranTestFiles).toEqual([]);
    expect(elapsedMs).toBeLessThan(100);

    // --no-cache forces re-running even when cached
    const forcedRun = await invoke(["run", "--story", "Delete item", "--no-cache", "--json"], root);
    expect(forcedRun.code).toBe(0);
    const forcedJson = JSON.parse(forcedRun.stdout);
    expect(forcedJson.skipped).toBe(false);
    expect(forcedJson.ranTestFiles).toEqual(["test/delete.test.ts"]);

    // Break test/create.test.ts -> only Create item becomes stale, fails, and writes evidence bundle!
    writeFile(
      root,
      "test/create.test.ts",
      [
        '// spec/index.md, "Story: Create item"',
        'import { describe, expect, it } from "vitest";',
        'import { createItem } from "../src/create.ts";',
        'describe("create item", () => {',
        '  it("fails intentionally", () => { expect(createItem("hi")).toBe("WRONG"); });',
        "});",
        "",
      ].join("\n"),
    );
    const failRun = await invoke(["run", "--changed", "--json"], root);
    expect(failRun.code).toBe(1);
    const failJson = JSON.parse(failRun.stdout);
    expect(failJson.ok).toBe(false);
    expect(failJson.ranTestFiles).toEqual(["test/create.test.ts"]);
    expect(failJson.evidence).toHaveLength(1);
    expect(fs.existsSync(failJson.evidence[0].summaryPath)).toBe(true);
    const receipts = readQaReceipts(root);
    const branch = Object.keys(receipts.branches)[0];
    expect(receipts.branches[branch]['spec/index.md, "Story: Create item"'].status).toBe("fail");

    // --json errors emit structured { ok: false, error } to stdout
    const badFlag = await invoke(["plan", "--bogus", "--json"], root);
    expect(badFlag.code).toBe(1);
    expect(JSON.parse(badFlag.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("--bogus") });

    const missingStory = await invoke(["record", "--story", "Nonexistent", "--status", "pass", "--json"], root);
    expect(missingStory.code).toBe(1);
    expect(JSON.parse(missingStory.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("Nonexistent") });

    // clean --json removes .cache/qa
    const cleanRes = await invoke(["clean", "--json"], root);
    expect(cleanRes.code).toBe(0);
    const cleanJson = JSON.parse(cleanRes.stdout);
    expect(cleanJson.removed).toBe(true);
    expect(clearQaCache(root).removed).toBe(false);
  });

  it("supports --summary on plan and status and env branch fallback when .git/HEAD is absent", async () => {
    const root = makeTwoStoryProject();
    const prevRemote = process.env.VIBESTACK_REMOTE_BRANCH;
    const prevHead = process.env.GITHUB_HEAD_REF;
    const prevRef = process.env.GITHUB_REF_NAME;
    try {
      delete process.env.VIBESTACK_REMOTE_BRANCH;
      delete process.env.GITHUB_HEAD_REF;
      delete process.env.GITHUB_REF_NAME;
      expect(getCurrentBranch(root)).toBe("default");

      process.env.GITHUB_REF_NAME = "ci-ref-branch";
      expect(getCurrentBranch(root)).toBe("ci-ref-branch");

      process.env.GITHUB_HEAD_REF = "pr-head-branch";
      expect(getCurrentBranch(root)).toBe("pr-head-branch");

      process.env.VIBESTACK_REMOTE_BRANCH = "remote-box-branch";
      expect(getCurrentBranch(root)).toBe("remote-box-branch");

      const planSummary = await invoke(["plan", "--changed", "--summary", "--json"], root);
      expect(planSummary.code).toBe(0);
      const planJson = JSON.parse(planSummary.stdout);
      expect(planJson.ok).toBe(true);
      expect(planJson.branch).toBe("remote-box-branch");
      expect(planJson.stories).toBeUndefined();
      expect(planJson.summary).toMatchObject({ total: 3, new: 2, uncovered: 1, selected: 2 });
      expect(planJson.selectedStoryIds).toHaveLength(2);
      expect(planJson.selectedTestFiles).toEqual(["test/create.test.ts", "test/delete.test.ts"]);
      expect(Array.isArray(planJson.unmappedChangedFiles)).toBe(true);

      const statusSummary = await invoke(["status", "--summary", "--json"], root);
      expect(statusSummary.code).toBe(0);
      const statusJson = JSON.parse(statusSummary.stdout);
      expect(statusJson.ok).toBe(true);
      expect(statusJson.branch).toBe("remote-box-branch");
      expect(statusJson.stories).toBeUndefined();
      expect(statusJson.coverage).toEqual({ covered: 2, uncovered: 1, total: 3 });
      expect(statusJson.selectedStoryIds).toHaveLength(3);
    } finally {
      if (prevRemote === undefined) delete process.env.VIBESTACK_REMOTE_BRANCH;
      else process.env.VIBESTACK_REMOTE_BRANCH = prevRemote;
      if (prevHead === undefined) delete process.env.GITHUB_HEAD_REF;
      else process.env.GITHUB_HEAD_REF = prevHead;
      if (prevRef === undefined) delete process.env.GITHUB_REF_NAME;
      else process.env.GITHUB_REF_NAME = prevRef;
    }
  });
});
