export interface StepOutcome {
  id: string;
  label: string;
  passed: boolean;
  durationMs: number;
  detail: string;
  metrics?: Record<string, number | string | boolean | null>;
}

export interface ChapterResult {
  chapter: number;
  slug: string;
  title: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  passed: boolean;
  steps: StepOutcome[];
  videoWebm?: string;
  videoMp4?: string;
  screenshots: string[];
  error?: string;
}

export interface LatencySummary {
  name: string;
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  avgMs: number;
}

export interface BenchmarkBundle {
  generatedAt: string;
  latencies: LatencySummary[];
  llm: {
    totalSpans: number;
    models: string[];
    providers: string[];
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedPromptTokens: number;
    cacheHitRatePct: number;
    totalCostUsd: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
    fallbacks: number;
  };
  safety: {
    canaryLeaks: number;
    teenViolations: number;
    crossAppLeaks: number;
    rawPiiFindings: number;
  };
  marketing: {
    banditArms: number;
    discoveredLeads: number;
    persistedLeads: number;
    supplyDemandBuckets: number;
    gameTicksRun: number;
  };
  observatory: {
    gameTicksRun: number;
    realMembersSeen: number;
    trajectoriesListed: number;
    sqlRowsReturned: number;
  };
}

export interface DbTableAudit {
  schema: string;
  table: string;
  rowCount: number;
  sampleRows: Record<string, unknown>[];
}

export interface DbAuditBundle {
  generatedAt: string;
  database: string;
  tables: DbTableAudit[];
}

export interface TrajectoryAuditSpan {
  traceId: string;
  appId: string;
  kind: string;
  status: string;
  model: string | null;
  provider: string | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costMicros: number;
  durationMs: number;
  objectKey: string;
  storageDriver: string;
  decryptState: string;
  promptPreview: string | null;
  completionPreview: string | null;
  flags: string[];
}

export interface TrajectoriesAuditBundle {
  generatedAt: string;
  trajectoryDir: string;
  blobFiles: Array<{ path: string; bytes: number }>;
  manifestCount: number;
  dekCount: number;
  shreddedTracesVerified: number;
  spans: TrajectoryAuditSpan[];
}

export interface LiveAccount {
  key: "maya" | "alex" | "sam" | "jordan" | "kid";
  name: string;
  phone: string;
  birthdate: string;
  age: number;
  ip: string;
  role: "adult_a" | "adult_b" | "adult_c" | "teen" | "under13";
  personId?: string;
  memberIds: Partial<Record<"ntwrk" | "slop" | "peon" | "friends", string>>;
  cookies: Partial<Record<"ntwrk" | "slop" | "peon" | "friends", string>>;
}

export interface GeneratedSecrets {
  platformHashKey: string;
  platformSessionSecret: string;
  platformProxySecret: string;
  serviceTurnSecret: string;
  adminToken: string;
  reviewerToken: string;
  safetyToken: string;
  analystToken: string;
  slopReviewerToken: string;
  networkServiceTokens: string;
  trajectoryMasterKey: string;
  marketingToken: string;
  marketingWebhookSecret: string;
  marketingUnsubscribeSecret: string;
  observatoryToken: string;
  opsMetricsToken: string;
  blooioWebhookSecret: string;
  calendarFreeBusySecret: string;
  leakLabelKey: string;
  telemetrySalt: string;
  devOtpCode: string;
}

export interface HarnessEndpoints {
  dbUrl: string;
  apiBase: string;
  staffBase: string;
  sites: Record<"ntwrk" | "slop" | "peon" | "friends", string>;
  observatoryBase: string;
  marketingBase: string;
  mockServicesBase: string;
  evidenceBase: string;
}

export interface HarnessConfig {
  repoRoot: string;
  outDir: string;
  chaptersDir: string;
  rawWebmDir: string;
  screenshotsDir: string;
  trajectoriesDir: string;
  photosDir: string;
  selectedChapters: Set<number>;
  skipVideo: boolean;
  runReviewEval: boolean;
  budgetUsd: number;
  ffmpegPath: string;
}

export interface AuditReportBundle {
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  passed: boolean;
  chapters: ChapterResult[];
  masterVideoPath?: string;
  reviewEval?: {
    ran: boolean;
    passed: boolean;
    exitCode: number;
    summary: string;
  };
  benchmarks: BenchmarkBundle;
  artifacts: {
    auditReportJson: string;
    benchmarkReportMd: string;
    dbAuditJson: string;
    trajectoriesAuditJson: string;
    masterVideoMp4?: string;
  };
}
