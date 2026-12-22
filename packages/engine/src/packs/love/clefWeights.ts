import { fileAt } from "../../../../core/src/runtime/files.ts";
// The decision model on top of Clef's answers (clef.ts): pluggable weights.
//
//   head      z_d = (b_d + sum_f w_d[f] x[f] - mean_d) / sd_d     for d in face, body, overall
//   gate      photos with P(exactly one adult) < gate.oneAdult are dropped
//   bodyType  argmax of Clef's body-type choice probabilities, if >= bodyType.minProb
//
// DEFAULT_CLEF_WEIGHTS is a DOCUMENTED PLACEHOLDER, not a fitted model: each dimension reads Clef's
// own zero-shot rating question for that dimension (overall also averages face and body), and the
// calibration assumes the 7-level answers centre on "typical" with SD of about 1.2 levels. Replace it
// with weights fitted on labelled pairs from our own raters (clef-fit/fit.ts; CLI
// `pnpm run clef fit`, packages/sim/clef-fit.ts; runbook packages/engine/src/packs/love/clef-fit/README.md), then
// recalibrate on the live member population (`pnpm run clef calibrate`) so 0 = the population mean and
// 1 = one population SD. Load a fitted file with `loadClefWeights(path)` (env CLEF_WEIGHTS_PATH on the
// platform).

export interface ClefHead { w: Record<string, number>; b: number }
/** What a fitted file was fitted on (written by clef-fit; aggregates only, no photo id or score). */
export interface ClefProvenance {
  fitter: string; fittedAt: string; commit?: string;
  /** sha256 of the label and feature files (the files themselves stay local). */
  pairsSha256?: string; featuresSha256?: string;
  photos: number; labels: number; raters: number; flaggedPhotos: number;
  split: { mode: "pair" | "photo"; holdout: number; seed: number };
  features: string[];
  dims: Record<"face" | "body" | "overall", { source: "fitted" | "base"; labels: number; l2: number | null; heldOutAccuracy: number | null; heldOutEce: number | null }>;
  /** Krippendorff's alpha per dimension (null without overlapping raters). */
  alpha: Record<"face" | "body" | "overall", number | null>;
  calibratedOn: string;
}
export interface ClefWeights {
  version: string;
  /** True for the shipped placeholder; fitted files set false and record their training data. */
  placeholder: boolean;
  /** Provenance: what the head was fitted on (pairs, raters, date), or why it is a placeholder. */
  notes: string;
  heads: { face: ClefHead; body: ClefHead; overall: ClefHead };
  calibration: { face: { mean: number; sd: number }; body: { mean: number; sd: number }; overall: { mean: number; sd: number } };
  gate: { oneAdult: number };
  bodyType: { minProb: number };
  /** Confidence multiplier (fitted files may raise it) and the spread assumed for a single photo. */
  confidence: { scale: number; singlePhotoSpread: number };
  /** Set on fitted files (absent on the placeholder). */
  provenance?: ClefProvenance;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

// 7 levels scaled to 0..1: "typical" = 0.5; one level = 1/6, so SD 1.2 levels = 0.2.
export const DEFAULT_CLEF_WEIGHTS: ClefWeights = deepFreeze({
  version: "placeholder-0",
  placeholder: true,
  notes: "Placeholder: Clef's zero-shot rating per dimension, calibrated by assumption (mean 0.5, sd 0.2). Not fitted on any labels. Fit with `pnpm run clef fit` and recalibrate on the member population before relying on it.",
  heads: {
    face: { w: { "rate.face": 1 }, b: 0 },
    body: { w: { "rate.body": 1 }, b: 0 },
    overall: { w: { "rate.overall": 0.5, "rate.face": 0.25, "rate.body": 0.25 }, b: 0 },
  },
  calibration: { face: { mean: 0.5, sd: 0.2 }, body: { mean: 0.5, sd: 0.2 }, overall: { mean: 0.5, sd: 0.2 } },
  gate: { oneAdult: 0.5 },
  bodyType: { minProb: 0.45 },
  confidence: { scale: 1, singlePhotoSpread: 0.6 },
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isUnitProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function validateClefWeights(w: ClefWeights): ClefWeights {
  if (!isRecord(w)) throw new Error("clef weights: expected an object");
  if (!isRecord(w.heads) || !isRecord(w.calibration)) throw new Error("clef weights: heads and calibration objects required");
  for (const d of ["face", "body", "overall"] as const) {
    const h = w.heads[d], c = w.calibration[d];
    if (
      !isRecord(h)
      || typeof h.b !== "number"
      || !Number.isFinite(h.b)
      || !isRecord(h.w)
      || Object.keys(h.w).length === 0
      || Object.values(h.w).some(x => typeof x !== "number" || !Number.isFinite(x))
    ) throw new Error(`clef weights: bad head ${d}`);
    if (
      !isRecord(c)
      || typeof c.mean !== "number"
      || !Number.isFinite(c.mean)
      || typeof c.sd !== "number"
      || !Number.isFinite(c.sd)
      || !(c.sd > 0)
    ) throw new Error(`clef weights: bad calibration ${d}`);
  }
  if (typeof w.version !== "string" || w.version.trim().length === 0) {
    throw new Error("clef weights: version required");
  }
  if (typeof w.placeholder !== "boolean") {
    throw new Error("clef weights: placeholder must be a boolean");
  }
  if (!isRecord(w.gate) || !isUnitProbability(w.gate.oneAdult)) {
    throw new Error("clef weights: gate.oneAdult must be a finite probability in [0, 1]");
  }
  if (!isRecord(w.bodyType) || !isUnitProbability(w.bodyType.minProb)) {
    throw new Error("clef weights: bodyType.minProb must be a finite probability in [0, 1]");
  }
  if (
    !isRecord(w.confidence)
    || typeof w.confidence.scale !== "number"
    || !Number.isFinite(w.confidence.scale)
    || !(w.confidence.scale > 0)
    || typeof w.confidence.singlePhotoSpread !== "number"
    || !Number.isFinite(w.confidence.singlePhotoSpread)
    || !(w.confidence.singlePhotoSpread > 0)
  ) {
    throw new Error("clef weights: confidence.scale and singlePhotoSpread must be finite positive numbers");
  }
  if (w.placeholder === false && !isRecord(w.provenance)) {
    throw new Error("clef weights: a fitted file (placeholder false) needs provenance");
  }
  return w;
}

/** Load a weights JSON file (as written by the fit CLI). */
export async function loadClefWeights(path: string): Promise<ClefWeights> {
  return validateClefWeights(JSON.parse(await fileAt(path).text()) as ClefWeights);
}
