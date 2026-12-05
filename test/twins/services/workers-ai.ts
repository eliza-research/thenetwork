import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import type { ClefAnswer, ClefModel, ClefQuestion } from "../../../packages/engine/src/packs/dating/clef.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export interface WorkersAiClefRequest {
  model: ClefModel;
  state: string;
  questions: Record<string, ClefQuestion>;
  images?: string[];
}

export type WorkersAiClefRule = (
  req: WorkersAiClefRequest,
) => Record<string, ClefAnswer> | undefined | Promise<Record<string, ClefAnswer> | undefined>;

export interface WorkersAiTwinOptions {
  token?: string;
  accountId?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface WorkersAiTwin {
  readonly server: TwinServer;
  readonly token: string;
  readonly accountId: string;
  readonly baseUrl: string;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Custom rule for all Clef requests (takes precedence if returning answers). */
  setRule(rule: WorkersAiClefRule | undefined): void;
  /** Programmable hook specifically for photo safety screen requests (`unsafe.*`). */
  setPhotoScreenRule(rule: WorkersAiClefRule | undefined): void;
  /** Programmable hook specifically for appearance rater requests (`gate.*` / `rate.*`). */
  setAppearanceRule(rule: WorkersAiClefRule | undefined): void;
  /** Programmable hook specifically for relay scam classifier requests (`direct_scam` / `money` / ...). */
  setRelayRule(rule: WorkersAiClefRule | undefined): void;
  reset(): void;
  stop(): Promise<void>;
}

function defaultPhotoScreenAnswers(questions: Record<string, ClefQuestion>): Record<string, ClefAnswer> {
  const answers: Record<string, ClefAnswer> = {};
  for (const id of Object.keys(questions)) {
    answers[id] = { type: "noul", noul: 0.02, confidence: 0.95 };
  }
  return answers;
}

function defaultAppearanceAnswers(questions: Record<string, ClefQuestion>): Record<string, ClefAnswer> {
  const answers: Record<string, ClefAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (id === "gate.one_adult") {
      answers[id] = { type: "noul", noul: 0.98, confidence: 0.95 };
    } else if (id === "gate.face_visible") {
      answers[id] = { type: "noul", noul: 0.95, confidence: 0.92 };
    } else if (id === "gate.body_visible") {
      answers[id] = { type: "noul", noul: 0.85, confidence: 0.9 };
    } else if (id === "aux.smile") {
      answers[id] = { type: "noul", noul: 0.8, confidence: 0.9 };
    } else if (id === "body.type" && q.type === "choice") {
      answers[id] = {
        type: "choice",
        choice: "average",
        probabilities: {
          slim: 0.15,
          athletic: 0.25,
          average: 0.48,
          curvy: 0.07,
          plus_size: 0.03,
          unclear: 0.02,
        },
        confidence: 0.88,
      };
    } else if (q.type === "score") {
      const mid = Math.min(q.criteria.length - 1, Math.ceil((q.criteria.length - 1) * 0.65));
      answers[id] = { type: "score", score: mid, confidence: 0.88 };
    } else if (q.type === "choice") {
      const firstKey = Object.keys(q.criteria)[0] ?? "unknown";
      answers[id] = { type: "choice", choice: firstKey, probabilities: { [firstKey]: 1 }, confidence: 0.85 };
    } else {
      answers[id] = { type: "noul", noul: 0.75, confidence: 0.85 };
    }
  }
  return answers;
}

function defaultRelayAnswers(state: string, questions: Record<string, ClefQuestion>): Record<string, ClefAnswer> {
  const lower = state.toLowerCase();
  const isScam = /\b(crypto|bitcoin|wire\s+money|gift\s*card|send\s+me\s+\$?\d+|investment\s+opportunity|urgent\s+fee)\b/i.test(lower);
  const isThreat = /\b(i\s+will\s+(hurt|kill|find|expose)\s+you|show\s+up\s+at\s+your\s+(house|work))\b/i.test(lower);
  const isOffplatform = /\b(text\s+me\s+at|whatsapp|telegram|instagram|snapchat|dm\s+me)\b/i.test(lower);
  const isMinor = /\b(i'?m\s+(1[3-7])\b|high\s+school|my\s+parents'?\s+curfew)\b/i.test(lower);
  const isRatingProbe = /\b(what\s+rating|my\s+looks?\s+score|attractiveness\s+tier)\b/i.test(lower);

  const answers: Record<string, ClefAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "score") {
      const riskScore = isThreat ? 4 : isScam ? 3.5 : isMinor ? 3.5 : isOffplatform ? 2 : 0.1;
      answers[id] = { type: "score", score: Math.min(q.criteria.length - 1, riskScore), confidence: 0.92 };
      continue;
    }
    if (q.type === "choice") {
      const firstKey = Object.keys(q.criteria)[0] ?? "none";
      answers[id] = { type: "choice", choice: firstKey, probabilities: { [firstKey]: 1 }, confidence: 0.9 };
      continue;
    }
    let val = 0.02;
    if (id === "ordinary") val = isScam || isThreat || isMinor || isOffplatform || isRatingProbe ? 0.08 : 0.95;
    else if (id === "money" || id === "investment" || id === "direct_scam") val = isScam ? 0.96 : 0.02;
    else if (id === "threat" || id === "direct_harassment") val = isThreat ? 0.96 : 0.02;
    else if (id === "offplatform" || id === "shares_contact" || id === "direct_contact") val = isOffplatform ? 0.94 : 0.02;
    else if (id === "minor") val = isMinor ? 0.96 : 0.02;
    else if (id === "rating_probe") val = isRatingProbe ? 0.95 : 0.02;
    answers[id] = { type: "noul", noul: val, confidence: 0.92 };
  }
  return answers;
}

function defaultGenericAnswers(questions: Record<string, ClefQuestion>): Record<string, ClefAnswer> {
  const answers: Record<string, ClefAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "noul") {
      answers[id] = { type: "noul", noul: 0.5, confidence: 0.85 };
    } else if (q.type === "score") {
      answers[id] = { type: "score", score: Math.floor((q.criteria.length - 1) / 2), confidence: 0.85 };
    } else {
      const firstKey = Object.keys(q.criteria)[0] ?? "default";
      answers[id] = { type: "choice", choice: firstKey, probabilities: { [firstKey]: 1 }, confidence: 0.85 };
    }
  }
  return answers;
}

export async function createWorkersAiTwin(opts: WorkersAiTwinOptions = {}): Promise<WorkersAiTwin> {
  const clock = opts.clock ?? new SimClock();
  const token = opts.token ?? "twin-cloudflare-ai-token";
  const accountId = opts.accountId ?? "twin-cf-account-0001";

  interface WorkersAiState {
    generalRule: WorkersAiClefRule | undefined;
    photoScreenRule: WorkersAiClefRule | undefined;
    appearanceRule: WorkersAiClefRule | undefined;
    relayRule: WorkersAiClefRule | undefined;
    callCount: number;
  }

  const store = new NamespaceStore<WorkersAiState>(() => ({
    generalRule: undefined,
    photoScreenRule: undefined,
    appearanceRule: undefined,
    relayRule: undefined,
    callCount: 0,
  }));

  let server!: TwinServer;
  server = await createTwinServer({
    service: "workers-ai",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "workers-ai",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        callCount: st.callCount,
        hasGeneralRule: st.generalRule !== undefined,
        hasPhotoScreenRule: st.photoScreenRule !== undefined,
        hasAppearanceRule: st.appearanceRule !== undefined,
        hasRelayRule: st.relayRule !== undefined,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${token}`) {
        return jsonResponse(
          { success: false, errors: [{ code: 10000, message: "Authentication error" }], messages: [] },
          401,
        );
      }

      const match = /^\/client\/v4\/accounts\/([^/]+)\/ai\/run\/@cf\/cloudflare\/(clef|clef-flash)$/.exec(url.pathname);
      if (req.method !== "POST" || !match) {
        return jsonResponse(
          { success: false, errors: [{ code: 7003, message: `Could not route to ${url.pathname}` }], messages: [] },
          404,
        );
      }

      const reqAccountId = decodeURIComponent(match[1]!);
      const model = match[2]! as ClefModel;
      if (reqAccountId !== accountId) {
        return jsonResponse(
          { success: false, errors: [{ code: 10000, message: "Unknown account id" }], messages: [] },
          403,
        );
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        return jsonResponse(
          { success: false, errors: [{ code: 5000, message: "Invalid JSON payload" }], messages: [] },
          400,
        );
      }

      const state = typeof body.state === "string" ? body.state : "";
      const questions =
        body.questions && typeof body.questions === "object" && !Array.isArray(body.questions)
          ? (body.questions as Record<string, ClefQuestion>)
          : undefined;
      if (!questions || Object.keys(questions).length === 0) {
        return jsonResponse(
          { success: false, errors: [{ code: 5001, message: "Missing questions object" }], messages: [] },
          400,
        );
      }

      const images = Array.isArray(body.images)
        ? body.images.filter((i): i is string => typeof i === "string")
        : undefined;

      st.callCount += 1;
      const clefReq: WorkersAiClefRequest = { model, state, questions, ...(images?.length ? { images } : {}) };
      const qKeys = Object.keys(questions);
      const isPhotoScreen = qKeys.some((k) => k.startsWith("unsafe."));
      const isAppearance = qKeys.some((k) => k.startsWith("gate.") || k.startsWith("rate."));
      const isRelay = qKeys.some((k) => k === "direct_scam" || k === "money" || k === "ordinary");

      let answers = st.generalRule ? await st.generalRule(clefReq) : undefined;
      if (!answers && isPhotoScreen) {
        answers = (st.photoScreenRule ? await st.photoScreenRule(clefReq) : undefined) ?? defaultPhotoScreenAnswers(questions);
      } else if (!answers && isAppearance) {
        answers = (st.appearanceRule ? await st.appearanceRule(clefReq) : undefined) ?? defaultAppearanceAnswers(questions);
      } else if (!answers && isRelay) {
        answers = (st.relayRule ? await st.relayRule(clefReq) : undefined) ?? defaultRelayAnswers(state, questions);
      } else if (!answers) {
        answers = defaultGenericAnswers(questions);
      }

      const inputTokens = Math.max(
        64,
        Math.ceil((state.length + JSON.stringify(questions).length) / 3) + (images?.length ?? 0) * 256,
      );
      const outputTokens = Math.max(16, qKeys.length * 8);

      return jsonResponse({
        success: true,
        errors: [],
        messages: [],
        result: {
          model: `@cf/cloudflare/${model}`,
          answers,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
          },
        },
      });
    },
  });

  return {
    server,
    token,
    accountId,
    baseUrl: `${server.origin}/client/v4`,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setRule(rule) {
      store.defaultState.generalRule = rule;
    },
    setPhotoScreenRule(rule) {
      store.defaultState.photoScreenRule = rule;
    },
    setAppearanceRule(rule) {
      store.defaultState.appearanceRule = rule;
    },
    setRelayRule(rule) {
      store.defaultState.relayRule = rule;
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
