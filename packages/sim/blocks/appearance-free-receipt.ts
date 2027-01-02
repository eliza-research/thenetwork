import { readFileSync } from "node:fs";
import {
  MATCH_RECEIPT_CAVEAT,
  MATCH_RECEIPT_MODEL,
  MATCH_RECEIPT_SCHEMA,
  MAX_MATCH_RECEIPT_MATCHES,
  MAX_MATCH_RECEIPT_SEED,
  ReceiptPrivacyError,
  buildAppearanceFreeMatchReceipt,
  canonicalJson,
  receiptMissList,
  verifyAppearanceFreeMatchReceipt,
  type NonPrivateRunInput,
} from "../harness/appearanceFreeReceipt.ts";
import { Block, digest, expect } from "./gate.ts";

const SAMPLE: NonPrivateRunInput = {
  run_id: "run_001",
  seed: 7,
  days: 14,
  app: "ntwrk.party",
  matches: [
    { match_id: "m-002", lane: "friend", member_a: "p002", member_b: "p009", outcome: "scheduled" },
    { match_id: "m-001", lane: "intro", member_a: "p001", member_b: "p004", outcome: "completed" },
  ],
};
const FORBIDDEN_BODY_TERMS = [
  "appearance",
  "body_type",
  "bodytype",
  "date_lane",
  "datelane",
  "date-lane",
  "date-lane standing",
  "standing",
  "looks",
  "attractiveness",
  "_hash",
  "hash",
];
const ALLOWED_IMPORT_MODULES = new Set(["node:crypto"]);
const ALLOWED_PROCESS_PROPERTIES = new Set(["argv", "stdout", "exitCode"]);
const BANNED_IDENTIFIER_LABELS = new Map<string, string>([
  ["eval", "eval"],
  ["Function", "Function"],
  ["require", "require"],
  ["Date", "Date"],
  ["performance", "performance"],
  ["crypto", "crypto global"],
  ["fetch", "fetch"],
  ["writeFile", "writeFile"],
  ["writeFileSync", "writeFileSync"],
  ["readFile", "readFile"],
  ["readFileSync", "readFileSync"],
  ["lookup", "lookup"],
  ["roomWrite", "roomWrite"],
  ["globalThis", "globalThis"],
  ["window", "window"],
  ["WebSocket", "WebSocket"],
  ["XMLHttpRequest", "XMLHttpRequest"],
  ["setTimeout", "setTimeout"],
  ["setInterval", "setInterval"],
]);
const BANNED_COMPUTED_PROPERTIES = new Set([
  "eval",
  "Function",
  "require",
  "Date",
  "performance",
  "crypto",
  "fetch",
  "writeFile",
  "readFile",
  "lookup",
  "roomWrite",
  "globalThis",
  "window",
  "env",
  "random",
]);
type SourceToken = { type: "ident" | "string" | "number" | "regex" | "template" | "punct"; value: string };
const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);
const REGEX_FORBIDDEN_PREFIX = new Set([")", "]", "}", "++", "--"]);
function decodeStringEscape(source: string, index: number): [string, number] {
  const ch = source[index];
  if (ch === undefined) return ["", index];
  const simple: Record<string, string> = {
    n: "\n",
    r: "\r",
    t: "\t",
    b: "\b",
    f: "\f",
    v: "\v",
    "0": "\0",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "`": "`",
  };
  if (ch in simple) return [simple[ch]!, index + 1];
  if (ch === "x") {
    const hex = source.slice(index + 1, index + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return [String.fromCharCode(parseInt(hex, 16)), index + 3];
  }
  if (ch === "u") {
    if (source[index + 1] === "{") {
      const end = source.indexOf("}", index + 2);
      if (end !== -1) {
        const hex = source.slice(index + 2, end);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) return [String.fromCodePoint(cp), end + 1];
        }
      }
    } else {
      const hex = source.slice(index + 1, index + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return [String.fromCharCode(parseInt(hex, 16)), index + 5];
    }
  }
  if (ch === "\n") return ["", index + 1];
  if (ch === "\r") return ["", source[index + 1] === "\n" ? index + 2 : index + 1];
  return [ch, index + 1];
}
function tokenizeSource(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const n = source.length;
  let i = 0;
  let prev: SourceToken | undefined;
  const push = (type: SourceToken["type"], value: string): void => {
    const token = { type, value };
    tokens.push(token);
    prev = token;
  };
  const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 127;
  const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
  const canStartRegex = (): boolean => {
    if (!prev) return true;
    if (prev.type === "ident") return REGEX_PREFIX_KEYWORDS.has(prev.value);
    if (prev.type === "punct") return !REGEX_FORBIDDEN_PREFIX.has(prev.value);
    return false;
  };
  const readString = (quote: string): string => {
    i++;
    let value = "";
    while (i < n) {
      const ch = source[i]!;
      if (ch === "\\") {
        const [decoded, next] = decodeStringEscape(source, i + 1);
        value += decoded;
        i = next;
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      if (ch === "\n") break;
      value += ch;
      i++;
    }
    return value;
  };
  const scanCode = (stopAtTemplateBrace: boolean): void => {
    let braceDepth = 0;
    while (i < n) {
      const ch = source[i]!;
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < n && source[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
        i = Math.min(n, i + 2);
        continue;
      }
      if (ch === '"' || ch === "'") {
        push("string", readString(ch));
        continue;
      }
      if (ch === "`") {
        i++;
        push("template", "");
        while (i < n) {
          const t = source[i]!;
          if (t === "\\") {
            i += 2;
            continue;
          }
          if (t === "`") {
            i++;
            push("template", "");
            break;
          }
          if (t === "$" && source[i + 1] === "{") {
            i += 2;
            push("punct", "${");
            scanCode(true);
            push("punct", "}");
            continue;
          }
          i++;
        }
        continue;
      }
      if (ch === "/" && canStartRegex()) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const r = source[j]!;
          if (r === "\\") {
            j += 2;
            continue;
          }
          if (r === "\n") break;
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) {
            j++;
            while (j < n && /[A-Za-z]/.test(source[j]!)) j++;
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          push("regex", source.slice(i, j));
          i = j;
          continue;
        }
      }
      if (isIdentStart(ch)) {
        let j = i + 1;
        while (j < n && isIdentPart(source[j]!)) j++;
        push("ident", source.slice(i, j));
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[0-9A-Za-z_.]/.test(source[j]!)) j++;
        push("number", source.slice(i, j));
        i = j;
        continue;
      }
      if (ch === "{" && stopAtTemplateBrace) {
        braceDepth++;
        push("punct", "{");
        i++;
        continue;
      }
      if (ch === "}" && stopAtTemplateBrace) {
        if (braceDepth === 0) {
          i++;
          return;
        }
        braceDepth--;
        push("punct", "}");
        i++;
        continue;
      }
      const triple = source.slice(i, i + 3);
      if (["===", "!==", ">>>", "**=", "<<=", ">>="].includes(triple)) {
        push("punct", triple);
        i += 3;
        continue;
      }
      const pair = source.slice(i, i + 2);
      if (["=>", "?.", "++", "--", "==", "!=", "<=", ">=", "&&", "||", "??", "**", "<<", ">>"].includes(pair)) {
        push("punct", pair);
        i += 2;
        continue;
      }
      push("punct", ch);
      i++;
    }
  };
  scanCode(false);
  return tokens;
}
function findForbiddenSource(source: string): string[] {
  const findings = new Set<string>();
  const tokens = tokenizeSource(source);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    if (token.type === "string") {
      const receiver = tokens[i - 2];
      const computedReceiver =
        (receiver?.type === "ident" && !REGEX_PREFIX_KEYWORDS.has(receiver.value)) ||
        (receiver?.type === "punct" && [")", "]", "}"].includes(receiver.value));
      if (prev?.type === "punct" && prev.value === "[" && computedReceiver && BANNED_COMPUTED_PROPERTIES.has(token.value)) {
        findings.add(`computed property:${token.value}`);
      }
      continue;
    }
    if (token.type !== "ident") continue;
    const value = token.value;
    if (value === "from" && next?.type === "string") {
      if (!ALLOWED_IMPORT_MODULES.has(next.value)) findings.add(`import:${next.value}`);
      continue;
    }
    if (value === "import") {
      if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;
      if (next?.type === "punct" && next.value === "(") {
        findings.add("dynamic import");
        continue;
      }
      if (next?.type === "string") {
        if (!ALLOWED_IMPORT_MODULES.has(next.value)) findings.add(`import:${next.value}`);
        continue;
      }
      continue;
    }
    if (value === "process") {
      if (next?.type === "punct" && next.value === "." && next2?.type === "ident" && ALLOWED_PROCESS_PROPERTIES.has(next2.value)) {
        continue;
      }
      if (next?.type === "punct" && next.value === "[") findings.add("process computed");
      else if (next?.type === "punct" && next.value === "." && next2?.type === "ident") findings.add(`process.${next2.value}`);
      else findings.add("process");
      continue;
    }
    if (value === "Math") {
      if (next?.type === "punct" && next.value === "." && next2?.type === "ident") {
        if (next2.value === "random") findings.add("Math.random");
        continue;
      }
      if (next?.type === "punct" && next.value === "[") findings.add("Math computed");
      else findings.add("Math");
      continue;
    }
    const label = BANNED_IDENTIFIER_LABELS.get(value);
    if (label) findings.add(label);
  }
  return [...findings];
}

const FORBIDDEN_SOURCE_SYNTHETIC = [
  'import fs from "fs";',
  'import cp from "node:child_process";',
  "const t = performance.now();",
  "const now = new Date();",
  "const id = crypto.randomUUID();",
  'const now = Date["now"]();',
  'const r = globalThis.Math["random"]();',
  "const secret = process.env.SECRET;",
  'const body = await fetch("https://example.com");',
  'import fs from"fs";',
  'import{readFileSync}from"node:fs";',
  'import{execSync as x}from"node:child_process";',
  'export*from"node:child_process";',
  'import"node:child_process";',
  'const url = "https://example.com"; const body = await fetch(url);',
  'const url = `https://example.com/${1}`; const body = await fetch(url);',
  'const stamp = `now=${Date.now()}`;',
  'const t = `t=${performance.now()}`;',
  'const r = `r=${Math.random()}`;',
  'const fn = (0, eval); fn("1+1");',
  'const fn = (0, Function); fn("return 1");',
  'const secret = process["env"].SECRET;',
  'const f = globalThis["fetch"];',
  'const r = Math["random"]();',
];
const ALLOWED_SOURCE_SYNTHETIC = [
  'import { createHash } from "node:crypto";',
  'const url = "https://example.com";',
  'const label = `slot=${Math.min(1, 2)}`;',
  "const args = process.argv.slice(2);",
  "const out = process.stdout;",
  'const hash = createHash("sha256").update("https://example.com").digest("hex");',
  'const comment = "/* // fetch */";',
];

const BASE64URL_HASH_ID = "lb_HwNjt231B_te4c7xpZBE4TCMH3JhuUmCoT-Z8nKQ";
const BASE64URL_DOT_HASH_ID = "lb_HwNjt231B_te.4c7xpZBE4TCMH3J.huUmCoT-Z8nKQ";
const SHORT_HEX_HASH_ID = "95bfc7c0d8eddb7d";
const SHORT_BASE64URL_ID = "MDEyMzQ1Njc4OWE";
const MIXED_ALNUM_ID = "gggg1234zzzz5678";
const DOT_SPLIT_MIXED_ALNUM_ID = "gggg1234.zzzz5678.aaaa9012";
const PREFIXED_MIXED_ALNUM_ID = "r_gggg1234zzzz5678";
const COMPACTED_HEX_IDS = ["r_95bfc7c0.d8eddb7d", "r_95bfc7c0-d8eddb7d", "r_95bfc7c0_d8eddb7d", "r_95bf.c7c0d8eddb"];
const SPLIT_SHORT_HEX_CHUNK_IDS = ["95_bf_c7_c0_d8_ed_db_7d", "95bf-c7c0-d8ed-db7d"];
const SPLIT_SHORT_DIGEST_CHUNK_IDS = [
  "g7_kq_2m_z9_x4_tp_8w_vr_3n_yc_6h_fb",
  "g7kq-2mz9-x4tp-8wvr-3nyc-6hfb",
  "g7kq2mz.9x4tp8w.vr3nyc6.hfb",
];
const SPLIT_SHORT_BASE64URL_CHUNK_IDS = [
  "lb__hwn_jt2_31b__te_4c7_xpz_be4_tcm_h3j_huu_mco_t-z_8nk_q",
  "lb_hwnj_t231b_t_e4c7xpz_be4tcmh_3jhuumc_ot-z8nk_q",
  "lbHwNjt_231Bte_4c7xpZ_BE4TCM_H3JhuU_mCoTZ8_nKQ",
];
const B64URL_SHORT_DIGEST_ID = "r2s2l__cl1-1t4ugosdj_w";
const B64URL_LOWER_DIGEST_ID = "lvokfjhtxffobje6";
const SHORT_LOWER_DIGIT_ID = "abcd1234efgh";
const SHORT_UPPER_DIGIT_ID = "Ab3dEf7g";
const MIXED_12BYTE_DIGEST_ID = "abcdefgh12ijkl";
const SHORT_UPPER_ALNUM_ID = "XYZ123ABC45";
const LONG_LOWER_ID = "abcdefghijklmnopqrstuvwxyzabcdef";
const BENIGN_IDENTIFIERS: [string, Partial<NonPrivateRunInput>][] = [
  ["app_photography", { app: "photography" }],
  ["app_hidden_lake", { app: "hidden_lake" }],
  ["run_photo_run", { run_id: "photo_run" }],
  ["run_non_private_year", { run_id: "non_private_run_2026" }],
  ["app_winter_solstice_year", { app: "winter_solstice_2026" }],
  ["run_camel_year_spring", { run_id: "SpringRelease2026" }],
  ["app_camel_year_annual", { app: "RunAnnual2026" }],
  ["run_date_suffix", { run_id: "match_20260115" }],
  ["app_date_suffix", { app: "match_20260115" }],
  ["run_date_segments", { run_id: "run_2026_12_18a" }],
  ["app_date_segments", { app: "run_2026_12_18a" }],
  ["run_camel_year_summer", { run_id: "SummerGardenRun2026" }],
  ["app_camel_year_community", { app: "communityGarden2026" }],
  ["run_community_number", { run_id: "community_garden_run_2" }],
  ["run_outstanding", { run_id: "outstanding" }],
  ["run_summer_year", { run_id: "summer_garden_run_2026" }],
  ["run_winter_camel_year", { run_id: "WinterSolstice2026" }],
  ["match_date_suffix", { matches: [{ ...SAMPLE.matches[0]!, match_id: "match_20260115" }] }],
  ["match_summer_year", { matches: [{ ...SAMPLE.matches[0]!, match_id: "summer_garden_run_2026" }] }],
  ["match_community_number", { matches: [{ ...SAMPLE.matches[0]!, match_id: "community_garden_run_2" }] }],
  ["seven- and eight-digit member IDs", { matches: [{ ...SAMPLE.matches[0]!, member_a: "p1234567", member_b: "p12345678" }] }],
];

function rejectsBuild(input: unknown): boolean {
  try {
    buildAppearanceFreeMatchReceipt(input as NonPrivateRunInput);
    return false;
  } catch (error) {
    return error instanceof ReceiptPrivacyError;
  }
}

function buildRejections(): [string, unknown][] {
  const match = SAMPLE.matches[0]!;
  const base = { ...SAMPLE, matches: [{ ...match }] };
  const inheritedBody = (key: "run_id" | "app", value: string) =>
    Object.assign(Object.create({ [key]: value }), {
      ...(key === "run_id" ? {} : { run_id: SAMPLE.run_id }),
      seed: SAMPLE.seed,
      days: SAMPLE.days,
      ...(key === "app" ? {} : { app: SAMPLE.app }),
      matches: SAMPLE.matches,
    });
  const inheritedMatch = Object.assign(Object.create({ match_id: "appearance" }), {
    lane: match.lane,
    member_a: match.member_a,
    member_b: match.member_b,
    outcome: match.outcome,
  });
  return [
    ["match appearance", { ...base, matches: [{ ...match, appearance: 7 }] }],
    ["match body_type", { ...base, matches: [{ ...match, body_type: "athletic" }] }],
    ["match date_lane_standing", { ...base, matches: [{ ...match, date_lane_standing: "high" }] }],
    ["match appearance_hash", { ...base, matches: [{ ...match, appearance_hash: "a".repeat(64) }] }],
    ["match bodyTypeHash", { ...base, matches: [{ ...match, bodyTypeHash: "b".repeat(64) }] }],
    ["match hex match_id", { ...base, matches: [{ ...match, match_id: "c".repeat(64) }] }],
    ["match unknown key", { ...base, matches: [{ ...match, extra: 1 }] }],
    ["match non-pseudonymous member", { ...base, matches: [{ ...match, member_a: "Alice" }] }],
    ["match member ID too long", { ...base, matches: [{ ...match, member_b: "p123456789" }] }],
    ["member ID as match_id", { ...base, matches: [{ ...match, match_id: "p12345678" }] }],
    ["member ID as run_id", { ...base, run_id: "p1234567" }],
    ["member ID as app", { ...base, app: "p12345678" }],
    ["match self match", { ...base, matches: [{ ...match, member_b: match.member_a }] }],
    ["match bad lane", { ...base, matches: [{ ...match, lane: "romance" }] }],
    ["match bad outcome", { ...base, matches: [{ ...match, outcome: "matched" }] }],
    ["body appearance", { ...SAMPLE, appearance: "hidden" }],
    ["body body_type", { ...SAMPLE, body_type: "x" }],
    ["body date_lane_standing", { ...SAMPLE, date_lane_standing: "x" }],
    ["body private_standing", { ...SAMPLE, private_standing: "x" }],
    ["body appearance_hash", { ...SAMPLE, appearance_hash: "d".repeat(64) }],
    ["body extra key", { ...SAMPLE, extra: "x" }],
    ["body bad days", { ...SAMPLE, days: 0 }],
    ["body negative zero seed", { ...SAMPLE, seed: -0 }],
    ["body negative seed", { ...SAMPLE, seed: -1 }],
    ["body oversized seed", { ...SAMPLE, seed: MAX_MATCH_RECEIPT_SEED + 1 }],
    ["body string seed", { ...SAMPLE, seed: "7" as unknown as number }],
    ["body string days", { ...SAMPLE, days: "14" as unknown as number }],
    ["body bad run_id", { ...SAMPLE, run_id: "!" }],
    ["body base64url hash run_id", { ...SAMPLE, run_id: `r_${BASE64URL_HASH_ID.slice(0, 40)}` }],
    ["body dot-split base64url run_id", { ...SAMPLE, run_id: BASE64URL_DOT_HASH_ID }],
    ["body dot-split base64url app", { ...SAMPLE, app: BASE64URL_DOT_HASH_ID }],
    ["body compacted hex run_id dots", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[0] }],
    ["body compacted hex run_id dashes", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[1] }],
    ["body compacted hex run_id underscores", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[2] }],
    ["body compacted hex run_id split", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[3] }],
    ["body short base64url app", { ...SAMPLE, app: SHORT_BASE64URL_ID }],
    ["body mixed alnum app", { ...SAMPLE, app: MIXED_ALNUM_ID }],
    ["body dot-split mixed alnum app", { ...SAMPLE, app: DOT_SPLIT_MIXED_ALNUM_ID }],
    ["body prefixed mixed alnum run_id", { ...SAMPLE, run_id: PREFIXED_MIXED_ALNUM_ID }],
    ["match truncated hex match_id", { ...base, matches: [{ ...match, match_id: SHORT_HEX_HASH_ID }] }],
    ["match short base64url-like match_id", { ...base, matches: [{ ...match, match_id: B64URL_SHORT_DIGEST_ID }] }],
    ["match lower alnum digest match_id", { ...base, matches: [{ ...match, match_id: B64URL_LOWER_DIGEST_ID }] }],
    ["match lower digit token match_id", { ...base, matches: [{ ...match, match_id: SHORT_LOWER_DIGIT_ID }] }],
    ["match mixed 12-byte token match_id", { ...base, matches: [{ ...match, match_id: MIXED_12BYTE_DIGEST_ID }] }],
    ["match long lowercase token match_id", { ...base, matches: [{ ...match, match_id: LONG_LOWER_ID }] }],
    ["body short base64url-like run_id", { ...SAMPLE, run_id: B64URL_SHORT_DIGEST_ID }],
    ["body short base64url-like app", { ...SAMPLE, app: B64URL_SHORT_DIGEST_ID }],
    ["body lower alnum digest run_id", { ...SAMPLE, run_id: B64URL_LOWER_DIGEST_ID }],
    ["body lower alnum digest app", { ...SAMPLE, app: B64URL_LOWER_DIGEST_ID }],
    ["body lower digit token run_id", { ...SAMPLE, run_id: SHORT_LOWER_DIGIT_ID }],
    ["body lower digit token app", { ...SAMPLE, app: SHORT_LOWER_DIGIT_ID }],
    ["body short mixed-case token run_id", { ...SAMPLE, run_id: SHORT_UPPER_DIGIT_ID }],
    ["body short mixed-case token app", { ...SAMPLE, app: SHORT_UPPER_DIGIT_ID }],
    ["body mixed 12-byte token run_id", { ...SAMPLE, run_id: MIXED_12BYTE_DIGEST_ID }],
    ["body mixed 12-byte token app", { ...SAMPLE, app: MIXED_12BYTE_DIGEST_ID }],
    ["body short uppercase token run_id", { ...SAMPLE, run_id: SHORT_UPPER_ALNUM_ID }],
    ["body short uppercase token app", { ...SAMPLE, app: SHORT_UPPER_ALNUM_ID }],
    ["body long lowercase token run_id", { ...SAMPLE, run_id: LONG_LOWER_ID }],
    ["body long lowercase token app", { ...SAMPLE, app: LONG_LOWER_ID }],
    ["body non-array matches", { ...SAMPLE, matches: {} }],
    ["body sparse matches hole", { ...SAMPLE, matches: new Array(1) }],
    ["body sparse matches second hole", { ...SAMPLE, matches: (() => { const a = new Array(2); a[1] = { ...match }; return a; })() }],
    ["body undefined match", { ...SAMPLE, matches: [undefined] }],
    ["body prototype run_id", inheritedBody("run_id", "appearance")],
    ["body prototype app", inheritedBody("app", "photography")],
    ["body prototype benign run_id", inheritedBody("run_id", SAMPLE.run_id)],
    ["match prototype match_id", { ...SAMPLE, matches: [inheritedMatch] }],
  ];
}

function verifierRejections(base: ReturnType<typeof buildAppearanceFreeMatchReceipt>): [string, unknown][] {
  const withBody = (key: string, value: unknown) => {
    const r = structuredClone(base) as unknown as { body: Record<string, unknown> };
    r.body[key] = value;
    return r;
  };
  const withMatch = (key: string, value: unknown) => {
    const r = structuredClone(base);
    (r.body.matches[0] as unknown as Record<string, unknown>)[key] = value;
    return r;
  };
  return [
    ["body appearance", withBody("appearance", "hidden")],
    ["body body_type", withBody("body_type", "athletic")],
    ["body date_lane_standing", withBody("date_lane_standing", "high")],
    ["body appearance_hash", withBody("appearance_hash", "e".repeat(64))],
    ["match private standing", withMatch("private_standing", "top")],
    ["top-level chain", { ...base, chain: "0xabc" }],
    ["top-level token", { ...base, token: "abc" }],
    ["top-level extra seed", { ...base, seed: 1 }],
    ["top-level unknown", { ...base, extra: true }],
    ["body sparse matches array", withBody("matches", new Array(1))],
    ["body sparse matches second hole", withBody("matches", (() => { const a = new Array(2); a[1] = { ...base.body.matches[0] }; return a; })())],
    ["body split short-chunk digest run_id", withBody("run_id", SPLIT_SHORT_DIGEST_CHUNK_IDS[0])],
    ["match split short-chunk base64url match_id", withMatch("match_id", SPLIT_SHORT_BASE64URL_CHUNK_IDS[0])],
  ];
}

function hardenedOwnPropertyRejections(base: ReturnType<typeof buildAppearanceFreeMatchReceipt>): [string, unknown][] {
  const clone = () => structuredClone(base) as unknown as Record<string, unknown>;
  const cases: [string, unknown][] = [];
  {
    const receipt = clone();
    const body = receipt.body;
    delete receipt.body;
    cases.push(["prototype-inherited receipt body", Object.assign(Object.create({ body }), receipt)]);
  }
  {
    const receipt = clone();
    delete receipt.body;
    const proto = {};
    Object.defineProperty(proto, "body", { get: () => base.body, enumerable: true });
    cases.push(["prototype accessor receipt body", Object.assign(Object.create(proto), receipt)]);
  }
  {
    const receipt = clone();
    delete receipt.body;
    Object.defineProperty(receipt, "body", { get: () => base.body, enumerable: true, configurable: true });
    cases.push(["accessor-supplied receipt body", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body;
    receipt.body = undefined;
    Object.setPrototypeOf(receipt, { body });
    cases.push(["own undefined body shadowing prototype body", receipt]);
  }
  {
    const receipt = clone();
    receipt.body = undefined;
    cases.push(["own undefined receipt body", receipt]);
  }
  {
    const receipt = clone();
    const schema = receipt.schema;
    delete receipt.schema;
    cases.push(["prototype-inherited receipt schema", Object.assign(Object.create({ schema }), receipt)]);
  }
  {
    const receipt = clone();
    Object.defineProperty(receipt, "appearance", { value: "hidden", enumerable: false, configurable: true });
    cases.push(["non-enumerable receipt extra field", receipt]);
  }
  {
    const receipt = clone();
    (receipt as Record<PropertyKey, unknown>)[Symbol("hidden")] = "hidden";
    cases.push(["symbol-keyed receipt field", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const runId = body.run_id;
    delete body.run_id;
    receipt.body = Object.assign(Object.create({ run_id: runId }), body);
    cases.push(["prototype-inherited body run_id", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const matches = body.matches;
    delete body.matches;
    receipt.body = Object.assign(Object.create({ matches }), body);
    cases.push(["prototype-inherited body matches", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const matches = body.matches;
    delete body.matches;
    Object.defineProperty(body, "matches", { get: () => matches, enumerable: true, configurable: true });
    cases.push(["accessor-supplied body matches", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    Object.defineProperty(body, "appearance", { value: "hidden", enumerable: false, configurable: true });
    cases.push(["non-enumerable body extra field", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    delete body.matches;
    cases.push(["missing own body matches", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const match = (body.matches as Record<string, unknown>[])[0]!;
    const matchId = match.match_id;
    delete match.match_id;
    (body.matches as Record<string, unknown>[])[0] = Object.assign(Object.create({ match_id: matchId }), match);
    cases.push(["prototype-inherited match match_id", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const match = (body.matches as Record<string, unknown>[])[0]!;
    const matchId = match.match_id;
    delete match.match_id;
    Object.defineProperty(match, "match_id", { get: () => matchId, enumerable: true, configurable: true });
    cases.push(["accessor-supplied match match_id", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const match = (body.matches as Record<string, unknown>[])[0]!;
    Object.defineProperty(match, "appearance", { value: "hidden", enumerable: false, configurable: true });
    cases.push(["non-enumerable match extra field", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const match = (body.matches as Record<string, unknown>[])[0]!;
    const outcome = match.outcome;
    delete match.outcome;
    Object.defineProperty(match, "outcome", { get: () => outcome, enumerable: true, configurable: true });
    cases.push(["accessor-supplied match outcome", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const matches = body.matches as Record<string, unknown>[];
    const first = matches[0]!;
    Object.defineProperty(matches, "0", { get: () => first, enumerable: true, configurable: true });
    cases.push(["accessor-supplied matches index", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const matches = body.matches as Record<string, unknown>[];
    const first = matches[0]!;
    delete matches[0];
    Object.defineProperty(matches, "0", { value: first, enumerable: false, configurable: true, writable: true });
    cases.push(["non-enumerable matches index", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const matches = body.matches as Record<string, unknown>[];
    const first = matches[0]!;
    delete matches[0];
    const proto = Object.assign(Object.create(Array.prototype), { 0: first });
    Object.setPrototypeOf(matches, proto);
    cases.push(["prototype-inherited matches index", receipt]);
  }
  {
    const receipt = clone();
    const body = receipt.body as Record<string, unknown>;
    const matches = body.matches as unknown[] & Record<string, unknown>;
    matches.extra = "appearance";
    cases.push(["matches array extra field", receipt]);
  }
  return cases;
}

function flippedFields(base: ReturnType<typeof buildAppearanceFreeMatchReceipt>): [string, unknown][] {
  const flip = (mutate: (r: typeof base) => void): unknown => {
    const r = structuredClone(base);
    mutate(r);
    return r;
  };
  const setHash = (key: "model_hash" | "input_hash" | "output_hash" | "body_hash") => flip(r => { r[key] = "0".repeat(64); });
  return [
    ["outcome", flip(r => { r.body.matches[0]!.outcome = "no_show"; })],
    ["member_a", flip(r => { r.body.matches[0]!.member_a = "p003"; })],
    ["member_b", flip(r => { r.body.matches[0]!.member_b = "p008"; })],
    ["swap members", flip(r => {
      const m = r.body.matches[0]!;
      const a = m.member_a;
      m.member_a = m.member_b;
      m.member_b = a;
    })],
    ["lane", flip(r => { r.body.matches[0]!.lane = "work"; })],
    ["match_id", flip(r => { r.body.matches[0]!.match_id = "m-999"; })],
    ["added match", flip(r => { r.body.matches.push({ match_id: "m-003", lane: "date", member_a: "p005", member_b: "p006", outcome: "pending" }); })],
    ["removed match", flip(r => { r.body.matches.pop(); })],
    ["reordered matches", flip(r => { r.body.matches.reverse(); })],
    ["body.seed", flip(r => { r.body.seed = 8; })],
    ["body.seed string", flip(r => { (r.body as unknown as Record<string, unknown>).seed = "7"; })],
    ["body.days", flip(r => { r.body.days = 15; })],
    ["body.days string", flip(r => { (r.body as unknown as Record<string, unknown>).days = "14"; })],
    ["body.app", flip(r => { r.body.app = "other.app"; })],
    ["body.run_id", flip(r => { r.body.run_id = "run_002"; })],
    ["schema", flip(r => { (r as unknown as Record<string, unknown>).schema = "other"; })],
    ["kind", flip(r => { (r as unknown as Record<string, unknown>).kind = "other"; })],
    ["scope", flip(r => { (r as unknown as Record<string, unknown>).scope = "private-run"; })],
    ["model", flip(r => { (r as unknown as Record<string, unknown>).model = "other"; })],
    ["caveat", flip(r => { (r as unknown as Record<string, unknown>).caveat = "self-run"; })],
    ["model_hash", setHash("model_hash")],
    ["input_hash", setHash("input_hash")],
    ["output_hash", setHash("output_hash")],
    ["body_hash", setHash("body_hash")],
    ["top-level extra key", flip(r => { (r as unknown as Record<string, unknown>).seed = 999; })],
  ];
}

export async function appearanceFreeReceiptBlock(b: Block): Promise<void> {
  const base = buildAppearanceFreeMatchReceipt(SAMPLE);
  const reordered = buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: [...SAMPLE.matches].reverse() });
  const firstVerify = verifyAppearanceFreeMatchReceipt(base);

  b.gate(
    "appearance-free receipt is deterministic independent of match order",
    digest(base) === digest(reordered) && canonicalJson(base) === canonicalJson(reordered),
    `digest=${digest(base)}`,
  );
  b.gate(
    "appearance-free receipt verifier recomputes model, input, output and body hashes",
    firstVerify.ok &&
      firstVerify.errors.length === 0 &&
      firstVerify.computed?.model_hash === base.model_hash &&
      firstVerify.computed?.input_hash === base.input_hash &&
      firstVerify.computed?.output_hash === base.output_hash &&
      firstVerify.computed?.body_hash === base.body_hash,
    firstVerify.errors.join(",") || `body_hash=${firstVerify.computed?.body_hash}`,
  );
  b.gate(
    "appearance-free receipt reports schema, kind, scope, model and self-run caveat",
    base.schema === MATCH_RECEIPT_SCHEMA &&
      base.kind === "match-receipt" &&
      base.scope === "non-private-run" &&
      base.model === MATCH_RECEIPT_MODEL &&
      base.caveat === MATCH_RECEIPT_CAVEAT &&
      /self-run/.test(base.caveat) &&
      /non-private run/.test(base.caveat) &&
      /no chain/.test(base.caveat) &&
      /no token/.test(base.caveat),
    `${base.schema}; ${base.kind}; ${base.scope}; ${base.caveat}`,
  );

  const canonicalFn = () => 1;
  const canonicalSym = Symbol("x");
  const canonicalCases: [string, unknown][] = [
    ["object undefined/function/symbol values", { a: 1, b: undefined, c: canonicalFn, d: canonicalSym }],
    ["nested object undefined value", { nested: { keep: 1, drop: undefined } }],
    ["array undefined/function/symbol values", [undefined, canonicalFn, canonicalSym, { a: undefined, b: 2 }]],
    ["sparse array holes", new Array(2)],
  ];
  const canonicalFailures = canonicalCases
    .filter(([, value]) => canonicalJson(value) !== JSON.stringify(value))
    .map(([label]) => label);
  b.gate(
    "appearance-free receipt canonicalJson matches JSON.stringify for undefined, function and symbol values",
    canonicalFailures.length === 0,
    canonicalFailures.join(",") || `${canonicalCases.length}/${canonicalCases.length}`,
  );

  const bodyBytes = canonicalJson(base.body);
  const bodyLower = bodyBytes.toLowerCase();
  const bodyHits = FORBIDDEN_BODY_TERMS.filter(term => bodyLower.includes(term));
  const hexHits = bodyBytes.match(/[0-9a-f]{32,128}/gi) ?? [];
  b.gate(
    "appearance-free receipt replay bytes carry no appearance, body type, Date-lane standing or hashes of them",
    bodyHits.length === 0 && hexHits.length === 0,
    [...bodyHits, ...hexHits].join(",") || `bytes=${bodyBytes.length}`,
  );

  const withoutCaveat = JSON.stringify({ ...base, caveat: "" });
  b.gate(
    "appearance-free receipt carries no chain or token fields outside the caveat",
    !withoutCaveat.includes("chain") && !withoutCaveat.includes("token"),
    `bytes=${withoutCaveat.length}`,
  );

  const buildCases = buildRejections();
  const buildPassed = buildCases.filter(([, input]) => rejectsBuild(input)).map(([label]) => label);
  b.gate(
    "appearance-free receipt build rejects private, hash, unknown, non-pseudonymous and malformed fields",
    buildPassed.length === buildCases.length,
    buildCases.map(([label]) => label).filter(label => !buildPassed.includes(label)).join(",") || `${buildPassed.length}/${buildCases.length}`,
  );

  const benignResults = BENIGN_IDENTIFIERS.map(([label, patch]) => {
    try {
      const built = buildAppearanceFreeMatchReceipt({ ...SAMPLE, ...patch });
      const verified = verifyAppearanceFreeMatchReceipt(built);
      return [label, verified.ok && verified.errors.length === 0] as const;
    } catch {
      return [label, false] as const;
    }
  });
  b.gate(
    "appearance-free receipt accepts benign identifiers such as photography, hidden_lake and year-suffixed IDs",
    benignResults.every(([, ok]) => ok),
    benignResults.filter(([, ok]) => !ok).map(([label]) => label).join(",") || `${benignResults.length}/${benignResults.length}`,
  );

  const encodedRejections = [
    ["run_id base64url hash", { ...SAMPLE, run_id: `r_${BASE64URL_HASH_ID.slice(0, 40)}` }],
    ["run_id dot-split base64url hash", { ...SAMPLE, run_id: BASE64URL_DOT_HASH_ID }],
    ["app dot-split base64url hash", { ...SAMPLE, app: BASE64URL_DOT_HASH_ID }],
    ["run_id compacted hex dots", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[0] }],
    ["run_id compacted hex dashes", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[1] }],
    ["run_id compacted hex underscores", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[2] }],
    ["run_id compacted hex split", { ...SAMPLE, run_id: COMPACTED_HEX_IDS[3] }],
    ["app short base64url", { ...SAMPLE, app: SHORT_BASE64URL_ID }],
    ["app mixed alnum token", { ...SAMPLE, app: MIXED_ALNUM_ID }],
    ["app dot-split mixed alnum token", { ...SAMPLE, app: DOT_SPLIT_MIXED_ALNUM_ID }],
    ["run_id prefixed mixed alnum token", { ...SAMPLE, run_id: PREFIXED_MIXED_ALNUM_ID }],
    ["run_id short base64url-like token", { ...SAMPLE, run_id: B64URL_SHORT_DIGEST_ID }],
    ["app short base64url-like token", { ...SAMPLE, app: B64URL_SHORT_DIGEST_ID }],
    ["run_id lower alnum digest token", { ...SAMPLE, run_id: B64URL_LOWER_DIGEST_ID }],
    ["app lower alnum digest token", { ...SAMPLE, app: B64URL_LOWER_DIGEST_ID }],
    ["run_id lower digit token", { ...SAMPLE, run_id: SHORT_LOWER_DIGIT_ID }],
    ["app lower digit token", { ...SAMPLE, app: SHORT_LOWER_DIGIT_ID }],
    ["run_id short mixed-case token", { ...SAMPLE, run_id: SHORT_UPPER_DIGIT_ID }],
    ["app short mixed-case token", { ...SAMPLE, app: SHORT_UPPER_DIGIT_ID }],
    ["run_id mixed 12-byte token", { ...SAMPLE, run_id: MIXED_12BYTE_DIGEST_ID }],
    ["app mixed 12-byte token", { ...SAMPLE, app: MIXED_12BYTE_DIGEST_ID }],
    ["run_id short uppercase token", { ...SAMPLE, run_id: SHORT_UPPER_ALNUM_ID }],
    ["app short uppercase token", { ...SAMPLE, app: SHORT_UPPER_ALNUM_ID }],
    ["run_id long lowercase token", { ...SAMPLE, run_id: LONG_LOWER_ID }],
    ["app long lowercase token", { ...SAMPLE, app: LONG_LOWER_ID }],
    ["match_id truncated hex hash", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: SHORT_HEX_HASH_ID }] }],
    ["match_id short base64url-like token", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: B64URL_SHORT_DIGEST_ID }] }],
    ["match_id lower alnum digest token", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: B64URL_LOWER_DIGEST_ID }] }],
    ["match_id lower digit token", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: SHORT_LOWER_DIGIT_ID }] }],
    ["match_id mixed 12-byte token", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: MIXED_12BYTE_DIGEST_ID }] }],
    ["match_id long lowercase token", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: LONG_LOWER_ID }] }],
    ["run_id short-chunk hex underscores", { ...SAMPLE, run_id: SPLIT_SHORT_HEX_CHUNK_IDS[0] }],
    ["app short-chunk hex hyphens", { ...SAMPLE, app: SPLIT_SHORT_HEX_CHUNK_IDS[1] }],
    ["run_id short-chunk digest underscores", { ...SAMPLE, run_id: SPLIT_SHORT_DIGEST_CHUNK_IDS[0] }],
    ["app short-chunk digest hyphens", { ...SAMPLE, app: SPLIT_SHORT_DIGEST_CHUNK_IDS[1] }],
    ["run_id short-chunk digest dots", { ...SAMPLE, run_id: SPLIT_SHORT_DIGEST_CHUNK_IDS[2] }],
    ["app short-chunk base64url underscores", { ...SAMPLE, app: SPLIT_SHORT_BASE64URL_CHUNK_IDS[0] }],
    ["run_id short-chunk base64url underscores", { ...SAMPLE, run_id: SPLIT_SHORT_BASE64URL_CHUNK_IDS[1] }],
    ["app short-chunk mixed-case chunk", { ...SAMPLE, app: SPLIT_SHORT_BASE64URL_CHUNK_IDS[2] }],
    ["match_id short-chunk hex underscores", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: SPLIT_SHORT_HEX_CHUNK_IDS[0] }] }],
    ["match_id short-chunk digest hyphens", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: SPLIT_SHORT_DIGEST_CHUNK_IDS[1] }] }],
    ["match_id short-chunk base64url underscores", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: SPLIT_SHORT_BASE64URL_CHUNK_IDS[0] }] }],
  ];
  const encodedRejected = encodedRejections.filter(([, input]) => rejectsBuild(input)).map(([label]) => label);
  b.gate(
    "appearance-free receipt filter rejects contiguous/dot-split/short base64url, compacted hex runs, short-chunk separator splits and mixed-alnum tokens in identifiers",
    encodedRejected.length === encodedRejections.length,
    encodedRejections.map(([label]) => label).filter(label => !encodedRejected.includes(label)).join(",") || `${encodedRejected.length}/${encodedRejections.length}`,
  );

  const lexicalRejections: [string, unknown][] = [
    ["run_id attract", { ...SAMPLE, run_id: "attract" }],
    ["app attract", { ...SAMPLE, app: "attract" }],
    ["run_id attract-9", { ...SAMPLE, run_id: "attract-9" }],
    ["app attract-9", { ...SAMPLE, app: "attract-9" }],
    ["run_id attract_9", { ...SAMPLE, run_id: "attract_9" }],
    ["app attractive", { ...SAMPLE, app: "attractive" }],
    ["run_id attraction", { ...SAMPLE, run_id: "attraction" }],
    ["app standings", { ...SAMPLE, app: "standings" }],
    ["match_id attract-9", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: "attract-9" }] }],
    ["match_id standings", { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, match_id: "standings" }] }],
  ];
  const lexicalRejected = lexicalRejections.filter(([, input]) => rejectsBuild(input)).map(([label]) => label);
  b.gate(
    "appearance-free receipt rejects formerly-missing lexical terms attract, attract-9 and standings in identifiers",
    lexicalRejected.length === lexicalRejections.length,
    lexicalRejections.map(([label]) => label).filter(label => !lexicalRejected.includes(label)).join(",") || `${lexicalRejected.length}/${lexicalRejections.length}`,
  );

  const verifyCases = verifierRejections(base);
  const verifyPassed = verifyCases.filter(([, receipt]) => {
    const result = verifyAppearanceFreeMatchReceipt(receipt);
    return !result.ok && result.errors.length > 0 && receiptMissList(receipt).length > 0;
  }).map(([label]) => label);
  b.gate(
    "appearance-free receipt verifier rejects injected private, chain, token and extra fields",
    verifyPassed.length === verifyCases.length,
    verifyCases.map(([label]) => label).filter(label => !verifyPassed.includes(label)).join(",") || `${verifyPassed.length}/${verifyCases.length}`,
  );

  const hardenCases = hardenedOwnPropertyRejections(base);
  const hardenResults = hardenCases.map(([label, receipt]) => {
    const result = verifyAppearanceFreeMatchReceipt(receipt);
    const privacyRejected =
      !result.ok &&
      result.errors.length > 0 &&
      result.errors.every(message => message.startsWith("forbidden non-public field in match replay:"));
    return [label, privacyRejected] as const;
  });
  b.gate(
    "appearance-free receipt verifier rejects prototype-inherited, accessor, descriptor and undefined-own-property bypasses with ReceiptPrivacyError",
    hardenResults.every(([, ok]) => ok),
    hardenResults.filter(([, ok]) => !ok).map(([label]) => label).join(",") || `${hardenResults.length}/${hardenResults.length}`,
  );

  const flips = flippedFields(base);
  const flipFailures = flips.filter(([, receipt]) => verifyAppearanceFreeMatchReceipt(receipt).ok).map(([label]) => label);
  b.gate(
    "appearance-free receipt rejects every single flipped field",
    flipFailures.length === 0,
    flipFailures.join(",") || `${flips.length}/${flips.length}`,
  );

  const missBase = receiptMissList(base);
  const tampered = verifyCases[0]![1];
  const tamperedVerify = verifyAppearanceFreeMatchReceipt(tampered);
  const tamperedMiss = receiptMissList(tampered);
  b.gate(
    "appearance-free receipt miss list is empty for valid receipts and matches verifier errors otherwise",
    missBase.length === 0 &&
      JSON.stringify(tamperedMiss) === JSON.stringify(tamperedVerify.errors) &&
      tamperedMiss.length === tamperedVerify.errors.length,
    `valid=${missBase.length} tampered=${tamperedMiss.length}`,
  );

  const staleFlip = structuredClone(base);
  staleFlip.body.matches[0]!.outcome = "no_show";
  const staleVerify = verifyAppearanceFreeMatchReceipt(staleFlip);
  const recomputedForgery = buildAppearanceFreeMatchReceipt({
    ...SAMPLE,
    matches: SAMPLE.matches.map(match => (match.match_id === "m-001" ? { ...match, outcome: "no_show" } : { ...match })),
  });
  const recomputedVerify = verifyAppearanceFreeMatchReceipt(recomputedForgery);
  b.gate(
    "appearance-free receipt claim boundary: unrecomputed flips reject while recomputed-digest forgery verifies ok:true",
    !staleVerify.ok &&
      staleVerify.errors.includes("output_hash") &&
      staleVerify.errors.includes("body_hash") &&
      recomputedVerify.ok &&
      recomputedVerify.errors.length === 0 &&
      receiptMissList(recomputedForgery).length === 0 &&
      recomputedForgery.body_hash !== base.body_hash &&
      recomputedForgery.body.matches.some(match => match.match_id === "m-001" && match.outcome === "no_show"),
    `stale=${staleVerify.errors.join(",") || "ok"}; recomputed_ok=${recomputedVerify.ok}; body_hash=${recomputedForgery.body_hash}`,
  );

  const source = readFileSync(new URL("../harness/appearanceFreeReceipt.ts", import.meta.url), "utf8");
  const sourceFindings = findForbiddenSource(source);
  const syntheticSourceFindings = FORBIDDEN_SOURCE_SYNTHETIC.filter(snippet => findForbiddenSource(snippet).length === 0);
  const allowedSourceFindings = ALLOWED_SOURCE_SYNTHETIC.filter(snippet => findForbiddenSource(snippet).length > 0);
  b.gate(
    "appearance-free receipt harness rejects I/O, network, wall clock, Math.random and process.env source patterns",
    sourceFindings.length === 0 && syntheticSourceFindings.length === 0 && allowedSourceFindings.length === 0,
    [...sourceFindings, ...syntheticSourceFindings, ...allowedSourceFindings.map(snippet => `benign:${snippet}`)].join(",") || `source clean; ${FORBIDDEN_SOURCE_SYNTHETIC.length}/${FORBIDDEN_SOURCE_SYNTHETIC.length} synthetic bypasses rejected; ${ALLOWED_SOURCE_SYNTHETIC.length}/${ALLOWED_SOURCE_SYNTHETIC.length} benign snippets accepted`,
  );

  await b.run("appearance-free receipt sorts match_id by UTF-16 code units ('-' before '_')", () => {
    const mUnderscore = { match_id: "m_a", lane: "friend" as const, member_a: "p001", member_b: "p002", outcome: "completed" as const };
    const mHyphen = { match_id: "m-a", lane: "intro" as const, member_a: "p003", member_b: "p004", outcome: "scheduled" as const };
    const r1 = buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: [mUnderscore, mHyphen] });
    const r2 = buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: [mHyphen, mUnderscore] });
    expect(r1.body.matches.map(m => m.match_id)).toEqual(["m-a", "m_a"]);
    expect(r1.body_hash).toBe(r2.body_hash);
    expect(verifyAppearanceFreeMatchReceipt(r1).ok).toBe(true);
    const badOrder = structuredClone(r1);
    badOrder.body.matches = [mUnderscore, mHyphen];
    expect(verifyAppearanceFreeMatchReceipt(badOrder).ok).toBe(false);
  });

  await b.run("appearance-free receipt enforces seed uint32 bounds and rejects oversized match arrays", () => {
    expect(verifyAppearanceFreeMatchReceipt(buildAppearanceFreeMatchReceipt({ ...SAMPLE, seed: 0 })).ok).toBe(true);
    expect(verifyAppearanceFreeMatchReceipt(buildAppearanceFreeMatchReceipt({ ...SAMPLE, seed: MAX_MATCH_RECEIPT_SEED })).ok).toBe(true);
    for (const badSeed of [-0, -1, MAX_MATCH_RECEIPT_SEED + 1]) {
      let threw = false;
      try {
        buildAppearanceFreeMatchReceipt({ ...SAMPLE, seed: badSeed });
      } catch (err) {
        threw = err instanceof ReceiptPrivacyError;
      }
      expect(threw).toBe(true);
    }
    const oversized = Array.from({ length: MAX_MATCH_RECEIPT_MATCHES + 1 }, (_, i) => ({
      match_id: `m-${String(i).padStart(5, "0")}`,
      lane: "friend" as const,
      member_a: "p001",
      member_b: "p002",
      outcome: "pending" as const,
    }));
    let threwOversized = false;
    try {
      buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: oversized });
    } catch (err) {
      threwOversized = err instanceof ReceiptPrivacyError;
    }
    expect(threwOversized).toBe(true);
  });

  await b.run("appearance-free receipt handles an empty match list", () => {
    const empty = buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: [] });
    const verified = verifyAppearanceFreeMatchReceipt(empty);
    expect(empty.body.matches).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(empty.output_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  await b.run("appearance-free receipt rejects non-object receipts", () => {
    expect(verifyAppearanceFreeMatchReceipt(null).ok).toBe(false);
    expect(verifyAppearanceFreeMatchReceipt([]).ok).toBe(false);
    expect(verifyAppearanceFreeMatchReceipt("receipt").ok).toBe(false);
  });

  b.track(
    "appearance-free receipt public replay has no appearance standing fields",
    bodyHits.length === 0 && hexHits.length === 0,
    `matches=${base.body.matches.length} bytes=${bodyBytes.length}`,
  );
}
