import type { TrackDocumentMetadata } from "../document.js";
import type {
  ActivityLapType,
  ActivityRecordType,
  ActivityType,
  FileType,
} from "../types.js";

/** FIT `date_time` uint32 invalid sentinel (`0xFFFFFFFF`). */
export const FIT_TIMESTAMP_INVALID_UINT32 = 0xffffffff;

/** Default earliest plausible activity timestamp (`2000-01-01T00:00:00.000Z`). */
export const DEFAULT_MIN_VALID_TIMESTAMP_MS = Date.UTC(2000, 0, 1, 0, 0, 0);

/** Default allowed future clock skew relative to `referenceNow` (24 hours). */
export const DEFAULT_MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/** Default gap threshold separating contiguous timestamp clusters (24 hours). */
export const DEFAULT_SEGMENT_GAP_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/** Default minimum share of valid records required for a dominant cluster. */
export const DEFAULT_DOMINANT_SEGMENT_MIN_RATIO = 0.85;

/** Default maximum share of valid records stripped as outlier clusters. */
export const DEFAULT_MAX_STRIPPED_OUTLIER_RATIO = 0.15;

const SUMMARY_EDGE_TOLERANCE_MS = 60 * 1000;
const ELAPSED_ABSOLUTE_TOLERANCE_SECONDS = 60;
const ELAPSED_RELATIVE_TOLERANCE_RATIO = 0.05;
const MAX_PLAUSIBLE_ELAPSED_SECONDS = 365 * 24 * 60 * 60;
const DUPLICATE_LOOKBACK_WINDOW = 16;
const RECOVERY_HR_MIN_BPM = 30;
const RECOVERY_HR_MAX_BPM = 220;
const RECOVERY_HR_END_LOOKBACK_MS = 60 * 1000;

export interface TimestampSanitizationOptions {
  /**
   * Enable or disable timestamp sanitization.
   * Defaults to `true`.
   */
  enabled?: boolean;
  /**
   * Reference "now" used to detect implausibly future timestamps.
   * Defaults to `new Date()`. Injectable for deterministic tests.
   */
  referenceNow?: Date | number;
  /**
   * Earliest valid timestamp (Date or UTC epoch ms).
   * Defaults to `2000-01-01T00:00:00.000Z`.
   */
  minValidTimestamp?: Date | number;
  /**
   * Maximum allowed clock skew ahead of `referenceNow` in milliseconds.
   * Defaults to 24 hours (`86_400_000` ms).
   */
  maxFutureSkewMs?: number;
  /**
   * Time gap between consecutive sorted valid records that splits them into
   * separate contiguous clusters, in milliseconds.
   * Defaults to 24 hours (`86_400_000` ms).
   */
  segmentGapThresholdMs?: number;
  /**
   * Minimum share `[0, 1]` of valid records the dominant cluster must hold in
   * order to strip minor outlier clusters.
   * Defaults to `0.85`.
   */
  dominantSegmentMinRatio?: number;
  /**
   * Maximum share `[0, 1]` of valid records that may be stripped as outlier
   * clusters.
   * Defaults to `0.15`.
   */
  maxStrippedOutlierRatio?: number;
}

export type TimestampRepairKind =
  | "invalid_timestamps_removed"
  | "outlier_segment_removed"
  | "duplicate_backward_removed"
  | "non_monotonic_clamped"
  | "session_summary_repaired"
  | "lap_summary_repaired"
  | "metadata_created_at_repaired";

export interface TimestampSanitizationRepair {
  /** Machine-readable repair category. */
  kind: TimestampRepairKind;
  /** Zero-based activity index when scoped to an activity. */
  activityIndex?: number;
  /** Zero-based lap index when scoped to a lap. */
  lapIndex?: number;
  /** Number of records or fields affected by this repair item. */
  count: number;
  /** Human-readable explanation suitable for logs and UI notices. */
  message: string;
  /** Optional structured before/after context for audit and telemetry. */
  details?: Record<string, string | number | boolean | null>;
}

export interface TimestampSanitizationReport {
  /** Whether timestamp sanitization was enabled for this operation. */
  enabled: boolean;
  /** True when any record, session summary, lap summary, or metadata timestamp was modified. */
  modified: boolean;
  /** Total activity records inspected across all activities/laps before sanitization. */
  inputRecordCount: number;
  /** Total activity records retained after sanitization. */
  outputRecordCount: number;
  /** Total activity records removed (`inputRecordCount - outputRecordCount`). */
  removedRecordCount: number;
  /** Records removed due to null/missing/NaN/0xFFFFFFFF/<minValid/>maxValid timestamps. */
  invalidTimestampRemovedCount: number;
  /** Records removed because they belonged to a minor outlier time cluster. */
  outlierSegmentRemovedCount: number;
  /** Exact stale duplicate records removed when stepping backward in time. */
  duplicateBackwardRemovedCount: number;
  /** Records whose timestamps were clamped/interpolated to preserve monotonic non-decreasing order. */
  clampedTimestampCount: number;
  /** Number of activity/session summaries repaired. */
  repairedSessionCount: number;
  /** Number of lap summaries repaired (or bad-only emptied laps dropped). */
  repairedLapCount: number;
  /** Reference "now" timestamp used for future-skew detection. */
  referenceNow: Date;
  /** Ordered list of structured repair entries (empty when `modified === false`). */
  repairs: TimestampSanitizationRepair[];
}

export interface TimestampSanitizationResult {
  activity: FileType;
  report: TimestampSanitizationReport;
}

interface ResolvedConfig {
  enabled: boolean;
  referenceNowMs: number;
  minValidMs: number;
  maxValidMs: number;
  segmentGapThresholdMs: number;
  dominantSegmentMinRatio: number;
  maxStrippedOutlierRatio: number;
}

type TimestampClassification =
  | { kind: "valid"; ms: number }
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "before_min"; ms: number }
  | { kind: "after_max"; ms: number };

interface FlatRecordEntry {
  lapArrayIndex: number;
  recordArrayIndex: number;
  streamIndex: number;
  record: ActivityRecordType;
  classification: TimestampClassification;
  effectiveMs?: number;
  droppedReason?: "invalid" | "outlier" | "duplicate_backward";
  clamped?: boolean;
}

function toEpochMs(value: Date | number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const ms = value instanceof Date ? value.valueOf() : value;
  return Number.isFinite(ms) ? ms : fallback;
}

function resolveConfig(
  options?: boolean | TimestampSanitizationOptions
): ResolvedConfig {
  const opts: TimestampSanitizationOptions =
    typeof options === "boolean" ? { enabled: options } : (options ?? {});
  const referenceNowMs = toEpochMs(opts.referenceNow, Date.now());
  const minValidMs = toEpochMs(
    opts.minValidTimestamp,
    DEFAULT_MIN_VALID_TIMESTAMP_MS
  );
  const maxFutureSkewMs =
    typeof opts.maxFutureSkewMs === "number" &&
    Number.isFinite(opts.maxFutureSkewMs) &&
    opts.maxFutureSkewMs >= 0
      ? opts.maxFutureSkewMs
      : DEFAULT_MAX_FUTURE_SKEW_MS;
  const segmentGapThresholdMs =
    typeof opts.segmentGapThresholdMs === "number" &&
    Number.isFinite(opts.segmentGapThresholdMs) &&
    opts.segmentGapThresholdMs > 0
      ? opts.segmentGapThresholdMs
      : DEFAULT_SEGMENT_GAP_THRESHOLD_MS;
  const dominantSegmentMinRatio =
    typeof opts.dominantSegmentMinRatio === "number" &&
    Number.isFinite(opts.dominantSegmentMinRatio) &&
    opts.dominantSegmentMinRatio > 0 &&
    opts.dominantSegmentMinRatio <= 1
      ? opts.dominantSegmentMinRatio
      : DEFAULT_DOMINANT_SEGMENT_MIN_RATIO;
  const maxStrippedOutlierRatio =
    typeof opts.maxStrippedOutlierRatio === "number" &&
    Number.isFinite(opts.maxStrippedOutlierRatio) &&
    opts.maxStrippedOutlierRatio >= 0 &&
    opts.maxStrippedOutlierRatio < 1
      ? opts.maxStrippedOutlierRatio
      : DEFAULT_MAX_STRIPPED_OUTLIER_RATIO;

  return {
    enabled: opts.enabled ?? true,
    referenceNowMs,
    minValidMs,
    maxValidMs: referenceNowMs + maxFutureSkewMs,
    segmentGapThresholdMs,
    dominantSegmentMinRatio,
    maxStrippedOutlierRatio,
  };
}

function classifyTimestamp(
  raw: unknown,
  minValidMs: number,
  maxValidMs: number
): TimestampClassification {
  if (raw === undefined || raw === null) {
    return { kind: "missing" };
  }

  let ms: number;
  if (raw instanceof Date) {
    ms = raw.valueOf();
  } else if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw === FIT_TIMESTAMP_INVALID_UINT32) {
      return { kind: "invalid" };
    }
    ms = raw;
  } else if (typeof raw === "string") {
    if (raw.trim() === "") return { kind: "invalid" };
    ms = Date.parse(raw);
  } else {
    return { kind: "invalid" };
  }

  if (!Number.isFinite(ms)) {
    return { kind: "invalid" };
  }
  if (ms < minValidMs) {
    return { kind: "before_min", ms };
  }
  if (ms > maxValidMs) {
    return { kind: "after_max", ms };
  }
  return { kind: "valid", ms };
}

const DUPLICATE_IGNORED_RECORD_KEYS = new Set([
  "index",
  "lapIndex",
  "timestamp",
]);

function deepValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.valueOf(), b.valueOf());
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (
    a !== null &&
    b !== null &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(aObj), ...Object.keys(bObj)]);
    for (const key of keys) {
      if (!deepValueEqual(aObj[key], bObj[key])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Returns true only if `candidate` and `prior` have identical sensor/payload
 * values across EVERY own field other than `index`, `lapIndex`, and `timestamp`.
 * Comparing all non-meta fields ensures changes in `temperature`, `coreTemperature`,
 * running/cycling dynamics, or developer fields are never falsely deduplicated.
 */
function isExactSensorDuplicate(
  candidate: ActivityRecordType,
  prior: ActivityRecordType
): boolean {
  const candidateRec = candidate as unknown as Record<string, unknown>;
  const priorRec = prior as unknown as Record<string, unknown>;
  const keys = new Set([
    ...Object.keys(candidateRec),
    ...Object.keys(priorRec),
  ]);
  for (const key of keys) {
    if (DUPLICATE_IGNORED_RECORD_KEYS.has(key)) continue;
    if (!deepValueEqual(candidateRec[key], priorRec[key])) {
      return false;
    }
  }
  return true;
}

function countAllActivityRecords(file: FileType): number {
  return (file.activities ?? []).reduce(
    (sum, activity) =>
      sum +
      (activity.laps ?? []).reduce(
        (lapSum, lap) => lapSum + (lap.records?.length ?? 0),
        0
      ),
    0
  );
}

interface SummaryRepairOutcome {
  modified: boolean;
  startTimeRepaired: boolean;
  timestampRepaired: boolean;
  endTimeRepaired: boolean;
  elapsedRepaired: boolean;
  repairedStartTime?: Date;
  repairedTimestamp?: Date;
  repairedEndTime?: Date;
  repairedElapsedTime?: number;
  details: Record<string, string | number | boolean | null>;
}

function evaluateSummaryRepair(
  summary: {
    startTime?: Date;
    timestamp?: Date;
    endTime?: Date;
    totalElapsedTime?: number;
    totalTimerTime?: number;
  },
  cleanStartMs: number,
  cleanEndMs: number,
  options: {
    removedLeading: boolean;
    removedTrailing: boolean;
    removedAny: boolean;
    clampedAny: boolean;
    clampedLeading: boolean;
    config: ResolvedConfig;
  }
): SummaryRepairOutcome {
  const {
    config,
    removedLeading,
    removedTrailing,
    removedAny,
    clampedAny,
    clampedLeading,
  } = options;
  const cleanSpanSeconds = Math.max(0, (cleanEndMs - cleanStartMs) / 1000);
  const startClass = classifyTimestamp(
    summary.startTime,
    config.minValidMs,
    config.maxValidMs
  );
  const tsClass = classifyTimestamp(
    summary.timestamp,
    config.minValidMs,
    config.maxValidMs
  );
  const endClass = classifyTimestamp(
    summary.endTime,
    config.minValidMs,
    config.maxValidMs
  );

  const details: Record<string, string | number | boolean | null> = {};
  let startTimeRepaired = false;
  let timestampRepaired = false;
  let endTimeRepaired = false;
  let elapsedRepaired = false;

  let repairedStartTime = summary.startTime;
  let repairedTimestamp = summary.timestamp;
  let repairedEndTime = summary.endTime;
  let repairedElapsedTime = summary.totalElapsedTime;

  // 1. Check startTime contamination
  const startInvalid =
    summary.startTime !== undefined && startClass.kind !== "valid";
  const startContaminatedByLeading =
    removedLeading &&
    startClass.kind === "valid" &&
    startClass.ms < cleanStartMs - SUMMARY_EDGE_TOLERANCE_MS;
  const startContaminatedByClampedLeading =
    clampedLeading &&
    startClass.kind === "valid" &&
    startClass.ms > cleanStartMs + SUMMARY_EDGE_TOLERANCE_MS;
  const startFarFromRecords =
    startClass.kind === "valid" &&
    (Math.abs(cleanStartMs - startClass.ms) > config.segmentGapThresholdMs ||
      startClass.ms > cleanEndMs + SUMMARY_EDGE_TOLERANCE_MS);

  if (
    startInvalid ||
    startContaminatedByLeading ||
    startContaminatedByClampedLeading ||
    startFarFromRecords ||
    (removedLeading && summary.startTime === undefined)
  ) {
    details.previousStartTime =
      startClass.kind === "valid" ||
      startClass.kind === "before_min" ||
      startClass.kind === "after_max"
        ? new Date(startClass.ms).toISOString()
        : null;
    repairedStartTime = new Date(cleanStartMs);
    details.repairedStartTime = repairedStartTime.toISOString();
    startTimeRepaired = true;
  }

  // 2. Check timestamp contamination (preserving valid FIT devices that set timestamp === startTime)
  const tsInvalid =
    summary.timestamp !== undefined && tsClass.kind !== "valid";
  const tsContaminatedByTrailing =
    removedTrailing &&
    tsClass.kind === "valid" &&
    tsClass.ms > cleanEndMs + SUMMARY_EDGE_TOLERANCE_MS;
  const tsBeforeStart =
    (removedLeading || clampedAny) &&
    tsClass.kind === "valid" &&
    tsClass.ms < cleanStartMs - SUMMARY_EDGE_TOLERANCE_MS;
  const tsFarFromRecords =
    tsClass.kind === "valid" &&
    Math.abs(tsClass.ms - cleanEndMs) > config.segmentGapThresholdMs &&
    Math.abs(tsClass.ms - cleanStartMs) > config.segmentGapThresholdMs;

  if (
    tsInvalid ||
    tsContaminatedByTrailing ||
    tsBeforeStart ||
    tsFarFromRecords
  ) {
    details.previousTimestamp =
      tsClass.kind === "valid" ||
      tsClass.kind === "before_min" ||
      tsClass.kind === "after_max"
        ? new Date(tsClass.ms).toISOString()
        : null;
    repairedTimestamp = new Date(cleanEndMs);
    details.repairedTimestamp = repairedTimestamp.toISOString();
    timestampRepaired = true;
  }

  // 3. Check endTime contamination (only when endTime was already present)
  if (summary.endTime !== undefined) {
    const endInvalid = endClass.kind !== "valid";
    const endContaminatedByTrailing =
      removedTrailing &&
      endClass.kind === "valid" &&
      endClass.ms > cleanEndMs + SUMMARY_EDGE_TOLERANCE_MS;
    const endBeforeStart =
      endClass.kind === "valid" &&
      endClass.ms < cleanStartMs - SUMMARY_EDGE_TOLERANCE_MS;
    const endFarFromRecords =
      endClass.kind === "valid" &&
      Math.abs(endClass.ms - cleanEndMs) > config.segmentGapThresholdMs;

    if (
      endInvalid ||
      endContaminatedByTrailing ||
      endBeforeStart ||
      endFarFromRecords
    ) {
      details.previousEndTime =
        endClass.kind === "valid" ||
        endClass.kind === "before_min" ||
        endClass.kind === "after_max"
          ? new Date(endClass.ms).toISOString()
          : null;
      repairedEndTime = new Date(cleanEndMs);
      details.repairedEndTime = repairedEndTime.toISOString();
      endTimeRepaired = true;
    }
  }

  // 4. Check totalElapsedTime contamination
  if (summary.totalElapsedTime !== undefined) {
    const rawElapsed = summary.totalElapsedTime;
    const effectiveStartMs =
      repairedStartTime instanceof Date &&
      Number.isFinite(repairedStartTime.valueOf())
        ? repairedStartTime.valueOf()
        : cleanStartMs;
    // If a lap's original valid end timestamp is within 60s of its last record
    // (e.g., lap ends at 09:15:06 while its last 1Hz sample was 09:15:05), preserve
    // exact wall-clock boundary alignment.
    const validOriginalTsMs =
      !timestampRepaired &&
      tsClass.kind === "valid" &&
      tsClass.ms >= cleanEndMs &&
      tsClass.ms <= cleanEndMs + SUMMARY_EDGE_TOLERANCE_MS
        ? tsClass.ms
        : cleanEndMs;
    const targetSpanSeconds = Math.max(
      cleanSpanSeconds,
      Math.max(0, (validOriginalTsMs - effectiveStartMs) / 1000)
    );
    const elapsedInvalid =
      !Number.isFinite(rawElapsed) ||
      rawElapsed < 0 ||
      rawElapsed > MAX_PLAUSIBLE_ELAPSED_SECONDS;
    const boundaryOrRecordsChanged =
      startTimeRepaired || timestampRepaired || endTimeRepaired || removedAny;
    const tolerance = Math.max(
      ELAPSED_ABSOLUTE_TOLERANCE_SECONDS,
      targetSpanSeconds * ELAPSED_RELATIVE_TOLERANCE_RATIO
    );
    const elapsedContaminatedAfterBoundaryChange =
      boundaryOrRecordsChanged &&
      Math.abs(rawElapsed - targetSpanSeconds) > tolerance;
    const elapsedWildlyExceedsRecords =
      rawElapsed - targetSpanSeconds > config.segmentGapThresholdMs / 1000;

    if (
      elapsedInvalid ||
      elapsedContaminatedAfterBoundaryChange ||
      elapsedWildlyExceedsRecords
    ) {
      details.previousElapsedTime = Number.isFinite(rawElapsed)
        ? rawElapsed
        : null;
      repairedElapsedTime = Math.round(targetSpanSeconds * 1000) / 1000;
      details.repairedElapsedTime = repairedElapsedTime;
      elapsedRepaired = true;
    }
  }

  const modified =
    startTimeRepaired || timestampRepaired || endTimeRepaired || elapsedRepaired;

  return {
    modified,
    startTimeRepaired,
    timestampRepaired,
    endTimeRepaired,
    elapsedRepaired,
    repairedStartTime,
    repairedTimestamp,
    repairedEndTime,
    repairedElapsedTime,
    details,
  };
}

interface ActivitySanitizationOutcome {
  activity: ActivityType;
  modified: boolean;
  inputRecordCount: number;
  outputRecordCount: number;
  invalidTimestampRemovedCount: number;
  outlierSegmentRemovedCount: number;
  duplicateBackwardRemovedCount: number;
  clampedTimestampCount: number;
  repairedSessionCount: number;
  repairedLapCount: number;
  repairs: TimestampSanitizationRepair[];
  cleanStartMs?: number;
  cleanEndMs?: number;
}

function sanitizeSingleActivity(
  activity: ActivityType,
  activityIndex: number,
  config: ResolvedConfig
): ActivitySanitizationOutcome {
  const sourceLaps = activity.laps ?? [];
  const entries: FlatRecordEntry[] = [];
  let streamIndex = 0;

  for (let lapArrayIndex = 0; lapArrayIndex < sourceLaps.length; lapArrayIndex++) {
    const lapRecords = sourceLaps[lapArrayIndex]?.records ?? [];
    for (
      let recordArrayIndex = 0;
      recordArrayIndex < lapRecords.length;
      recordArrayIndex++
    ) {
      const record = lapRecords[recordArrayIndex];
      const classification = classifyTimestamp(
        record.timestamp,
        config.minValidMs,
        config.maxValidMs
      );
      entries.push({
        lapArrayIndex,
        recordArrayIndex,
        streamIndex: streamIndex++,
        record,
        classification,
        effectiveMs:
          classification.kind === "valid" ? classification.ms : undefined,
      });
    }
  }

  const inputRecordCount = entries.length;
  const repairs: TimestampSanitizationRepair[] = [];

  // Summary-only or empty activity: nothing to sanitize.
  if (inputRecordCount === 0) {
    return {
      activity,
      modified: false,
      inputRecordCount: 0,
      outputRecordCount: 0,
      invalidTimestampRemovedCount: 0,
      outlierSegmentRemovedCount: 0,
      duplicateBackwardRemovedCount: 0,
      clampedTimestampCount: 0,
      repairedSessionCount: 0,
      repairedLapCount: 0,
      repairs,
    };
  }

  const validEntries = entries.filter((e) => e.classification.kind === "valid");

  // Timeless activity (e.g., untimed GPX) or all-invalid activity:
  // never destroy 100% of records when no valid timestamps exist.
  if (validEntries.length === 0) {
    return {
      activity,
      modified: false,
      inputRecordCount,
      outputRecordCount: inputRecordCount,
      invalidTimestampRemovedCount: 0,
      outlierSegmentRemovedCount: 0,
      duplicateBackwardRemovedCount: 0,
      clampedTimestampCount: 0,
      repairedSessionCount: 0,
      repairedLapCount: 0,
      repairs,
    };
  }

  // ==================== Stage 1: Invalid timestamps ====================
  let invalidTimestampRemovedCount = 0;
  for (const entry of entries) {
    if (entry.classification.kind !== "valid") {
      entry.droppedReason = "invalid";
      invalidTimestampRemovedCount++;
    }
  }
  if (invalidTimestampRemovedCount > 0) {
    repairs.push({
      kind: "invalid_timestamps_removed",
      activityIndex,
      count: invalidTimestampRemovedCount,
      message: `Removed ${invalidTimestampRemovedCount} record(s) with invalid or out-of-range timestamps.`,
    });
  }

  // ==================== Stage 2: Dominant time-cluster filtering ====================
  // Cluster valid timestamps chronologically so that any gap > segmentGapThresholdMs
  // splits the series into contiguous time clusters. Even if a trailing glitch landed
  // between laps during FIT lap partitioning, clustering groups the true activity cleanly.
  let outlierSegmentRemovedCount = 0;
  const sortedValid = [...validEntries].sort(
    (a, b) => a.effectiveMs! - b.effectiveMs! || a.streamIndex - b.streamIndex
  );
  const clusters: FlatRecordEntry[][] = [];
  for (const entry of sortedValid) {
    const current = clusters.at(-1);
    if (
      !current ||
      entry.effectiveMs! - current.at(-1)!.effectiveMs! >
        config.segmentGapThresholdMs
    ) {
      clusters.push([entry]);
    } else {
      current.push(entry);
    }
  }

  if (clusters.length > 1) {
    // Choose cluster with the largest record count (tie-break by wider span, then latest).
    let dominantCluster = clusters[0];
    for (let i = 1; i < clusters.length; i++) {
      const candidate = clusters[i];
      if (candidate.length > dominantCluster.length) {
        dominantCluster = candidate;
      } else if (candidate.length === dominantCluster.length) {
        const candidateSpan =
          candidate.at(-1)!.effectiveMs! - candidate[0].effectiveMs!;
        const dominantSpan =
          dominantCluster.at(-1)!.effectiveMs! -
          dominantCluster[0].effectiveMs!;
        if (
          candidateSpan > dominantSpan ||
          (candidateSpan === dominantSpan &&
            candidate[0].effectiveMs! > dominantCluster[0].effectiveMs!)
        ) {
          dominantCluster = candidate;
        }
      }
    }

    const totalValid = sortedValid.length;
    const strippedCount = totalValid - dominantCluster.length;
    const dominantRatio = dominantCluster.length / totalValid;
    const strippedRatio = strippedCount / totalValid;

    if (
      dominantCluster.length >= 2 &&
      strippedCount >= 1 &&
      dominantRatio >= config.dominantSegmentMinRatio &&
      strippedRatio <= config.maxStrippedOutlierRatio
    ) {
      const dominantSet = new Set(dominantCluster);
      let droppedMinMs = Number.POSITIVE_INFINITY;
      let droppedMaxMs = Number.NEGATIVE_INFINITY;
      for (const entry of validEntries) {
        if (!dominantSet.has(entry)) {
          entry.droppedReason = "outlier";
          outlierSegmentRemovedCount++;
          droppedMinMs = Math.min(droppedMinMs, entry.effectiveMs!);
          droppedMaxMs = Math.max(droppedMaxMs, entry.effectiveMs!);
        }
      }
      if (outlierSegmentRemovedCount > 0) {
        repairs.push({
          kind: "outlier_segment_removed",
          activityIndex,
          count: outlierSegmentRemovedCount,
          message: `Removed ${outlierSegmentRemovedCount} outlier record(s) separated by more than ${Math.round(config.segmentGapThresholdMs / 3_600_000)}h from the dominant activity segment.`,
          details: {
            dominantRecordCount: dominantCluster.length,
            dominantStartTime: new Date(
              dominantCluster[0].effectiveMs!
            ).toISOString(),
            dominantEndTime: new Date(
              dominantCluster.at(-1)!.effectiveMs!
            ).toISOString(),
            droppedStartTime: new Date(droppedMinMs).toISOString(),
            droppedEndTime: new Date(droppedMaxMs).toISOString(),
          },
        });
      }
    }
  }

  // ==================== Stage 3: Monotonic non-decreasing enforcement ====================
  const surviving = entries.filter((entry) => entry.droppedReason === undefined);
  let duplicateBackwardRemovedCount = 0;
  let clampedTimestampCount = 0;

  // Pass 3a: Detect isolated single-point forward spikes (both leading and mid-stream).
  // Catching forward spikes before Pass 3b prevents a single future-jumping record
  // from locking all subsequent valid records to the spiked timestamp.
  if (
    surviving.length >= 3 &&
    surviving[0].effectiveMs! > surviving[1].effectiveMs! &&
    surviving[0].effectiveMs! > surviving[2].effectiveMs! &&
    surviving[1].effectiveMs! <= surviving[2].effectiveMs!
  ) {
    surviving[0].effectiveMs = surviving[1].effectiveMs!;
    surviving[0].clamped = true;
    clampedTimestampCount++;
  }

  let runningMaxMs = surviving[0]?.effectiveMs ?? Number.NEGATIVE_INFINITY;
  for (let i = 1; i < surviving.length - 1; i++) {
    const anchorPrevMs = runningMaxMs;
    const currMs = surviving[i].effectiveMs!;
    const nextMs = surviving[i + 1].effectiveMs!;
    if (currMs > anchorPrevMs && currMs > nextMs) {
      if (nextMs > anchorPrevMs) {
        const midpoint =
          anchorPrevMs % 1000 === 0 && nextMs % 1000 === 0
            ? Math.floor((anchorPrevMs + nextMs) / 2000) * 1000
            : Math.round((anchorPrevMs + nextMs) / 2);
        surviving[i].effectiveMs = Math.max(
          anchorPrevMs,
          Math.min(nextMs, midpoint)
        );
        surviving[i].clamped = true;
        clampedTimestampCount++;
      } else {
        // nextMs <= anchorPrevMs: distinguish a true forward spike at `i`
        // (where subsequent records resume strictly between anchorPrevMs and currMs)
        // from normal progression at `i` followed by trailing backward/duplicate records.
        let resumedMs: number | undefined;
        for (let k = i + 2; k < surviving.length; k++) {
          const candidateMs = surviving[k].effectiveMs!;
          if (candidateMs > anchorPrevMs) {
            resumedMs = candidateMs;
            break;
          }
        }
        const isForwardSpike = resumedMs !== undefined && resumedMs < currMs;
        if (isForwardSpike) {
          surviving[i].effectiveMs = anchorPrevMs;
          surviving[i].clamped = true;
          clampedTimestampCount++;
        }
      }
    }
    if (surviving[i].effectiveMs! > runningMaxMs) {
      runningMaxMs = surviving[i].effectiveMs!;
    }
  }

  // Pass 3b: Enforce t[i] >= maxSoFar across remaining stream order.
  // Drop exact stale sensor duplicates stepping backward; clamp records carrying distinct sensor data.
  const keptRecords: FlatRecordEntry[] = [];
  for (const entry of surviving) {
    const prev = keptRecords.at(-1);
    if (prev && entry.effectiveMs! < prev.effectiveMs!) {
      const lookbackStart = Math.max(
        0,
        keptRecords.length - DUPLICATE_LOOKBACK_WINDOW
      );
      let isStaleDuplicate = false;
      for (let j = keptRecords.length - 1; j >= lookbackStart; j--) {
        const candidate = keptRecords[j];
        if (
          candidate.classification.kind === "valid" &&
          candidate.classification.ms === entry.effectiveMs &&
          isExactSensorDuplicate(entry.record, candidate.record)
        ) {
          isStaleDuplicate = true;
          break;
        }
      }

      if (isStaleDuplicate) {
        entry.droppedReason = "duplicate_backward";
        duplicateBackwardRemovedCount++;
        continue;
      }

      entry.effectiveMs = prev.effectiveMs!;
      if (!entry.clamped) {
        entry.clamped = true;
        clampedTimestampCount++;
      }
    }
    keptRecords.push(entry);
  }

  if (duplicateBackwardRemovedCount > 0) {
    repairs.push({
      kind: "duplicate_backward_removed",
      activityIndex,
      count: duplicateBackwardRemovedCount,
      message: `Removed ${duplicateBackwardRemovedCount} stale duplicate record(s) with backward timestamps.`,
    });
  }
  if (clampedTimestampCount > 0) {
    repairs.push({
      kind: "non_monotonic_clamped",
      activityIndex,
      count: clampedTimestampCount,
      message: `Adjusted ${clampedTimestampCount} non-monotonic record timestamp(s) while preserving sensor measurements.`,
    });
  }

  // ==================== Stage 4: Rebuild laps & repair contaminated summaries ====================
  const cleanStartMs = keptRecords[0]!.effectiveMs!;
  const cleanEndMs = keptRecords.at(-1)!.effectiveMs!;
  const firstKeptStreamIndex = keptRecords[0]!.streamIndex;
  const lastKeptStreamIndex = keptRecords.at(-1)!.streamIndex;
  const removedLeadingActivity = firstKeptStreamIndex > 0;
  const removedTrailingActivity = lastKeptStreamIndex < inputRecordCount - 1;
  const removedAnyActivity = keptRecords.length < inputRecordCount;

  // Group kept entries back to their source laps.
  const keptByLap = new Map<number, FlatRecordEntry[]>();
  const droppedCountByLap = new Map<number, number>();
  for (const entry of entries) {
    if (entry.droppedReason !== undefined) {
      droppedCountByLap.set(
        entry.lapArrayIndex,
        (droppedCountByLap.get(entry.lapArrayIndex) ?? 0) + 1
      );
    } else {
      const list = keptByLap.get(entry.lapArrayIndex);
      if (list) list.push(entry);
      else keptByLap.set(entry.lapArrayIndex, [entry]);
    }
  }

  let repairedLapCount = 0;
  let anyLapModified = false;
  const nextLaps: ActivityLapType[] = [];

  for (let lapIdx = 0; lapIdx < sourceLaps.length; lapIdx++) {
    const lap = sourceLaps[lapIdx];
    const sourceRecords = lap.records ?? [];
    const keptForLap = keptByLap.get(lapIdx) ?? [];
    const droppedInLap = droppedCountByLap.get(lapIdx) ?? 0;

    // Drop a lap that previously held records ONLY if 100% of its records were
    // removed as bad timestamps and other laps retain valid records.
    // Summary-only laps (which started with 0 records) are always preserved.
    if (
      sourceRecords.length > 0 &&
      keptForLap.length === 0 &&
      keptRecords.length > 0
    ) {
      anyLapModified = true;
      repairedLapCount++;
      repairs.push({
        kind: "lap_summary_repaired",
        activityIndex,
        lapIndex: lapIdx,
        count: droppedInLap,
        message: `Removed lap ${lapIdx} containing only ${droppedInLap} corrupt timestamp record(s).`,
        details: { droppedEmptyGlitchLap: true },
      });
      continue;
    }

    if (keptForLap.length === 0) {
      const outputLapIndex = nextLaps.length;
      if (lap.index !== outputLapIndex) {
        anyLapModified = true;
        nextLaps.push({
          ...lap,
          index: outputLapIndex,
        });
      } else {
        nextLaps.push(lap);
      }
      continue;
    }

    const lapCleanStartMs = keptForLap[0].effectiveMs!;
    const lapCleanEndMs = keptForLap.at(-1)!.effectiveMs!;
    const lapRemovedLeading = keptForLap[0].recordArrayIndex > 0;
    const lapRemovedTrailing =
      keptForLap.at(-1)!.recordArrayIndex < sourceRecords.length - 1;
    const lapRemovedAny = droppedInLap > 0;
    const lapHasClamped = keptForLap.some((entry) => entry.clamped);

    const lapSummaryOutcome = evaluateSummaryRepair(
      lap,
      lapCleanStartMs,
      lapCleanEndMs,
      {
        removedLeading: lapRemovedLeading,
        removedTrailing: lapRemovedTrailing,
        removedAny: lapRemovedAny,
        clampedAny: lapHasClamped,
        clampedLeading: Boolean(keptForLap[0]?.clamped),
        config,
      }
    );

    const outputLapIndex = nextLaps.length;
    const lapIndexChanged = outputLapIndex !== lap.index;
    const needsLapClone =
      lapRemovedAny ||
      lapHasClamped ||
      lapSummaryOutcome.modified ||
      lapIndexChanged;

    if (!needsLapClone) {
      nextLaps.push(lap);
      continue;
    }

    anyLapModified = true;
    const nextLapRecords = keptForLap.map((entry, idx) => {
      const needsRecordClone =
        entry.clamped ||
        entry.record.index !== idx ||
        entry.record.lapIndex !== outputLapIndex;
      if (!needsRecordClone) return entry.record;
      return {
        ...entry.record,
        index: idx,
        lapIndex: outputLapIndex,
        ...(entry.clamped ? { timestamp: new Date(entry.effectiveMs!) } : {}),
      };
    });

    const updatedLap: ActivityLapType = {
      ...lap,
      index: outputLapIndex,
      records: nextLapRecords,
      ...(lapSummaryOutcome.startTimeRepaired
        ? { startTime: lapSummaryOutcome.repairedStartTime }
        : {}),
      ...(lapSummaryOutcome.timestampRepaired
        ? { timestamp: lapSummaryOutcome.repairedTimestamp }
        : {}),
      ...(lapSummaryOutcome.endTimeRepaired
        ? { endTime: lapSummaryOutcome.repairedEndTime }
        : {}),
      ...(lapSummaryOutcome.elapsedRepaired
        ? { totalElapsedTime: lapSummaryOutcome.repairedElapsedTime }
        : {}),
    };

    if (lapSummaryOutcome.modified) {
      repairedLapCount++;
      repairs.push({
        kind: "lap_summary_repaired",
        activityIndex,
        lapIndex: outputLapIndex,
        count: 1,
        message: `Repaired contaminated summary timestamps/duration on lap ${outputLapIndex}.`,
        details: lapSummaryOutcome.details,
      });
    }

    nextLaps.push(updatedLap);
  }

  // Evaluate session / activity summary repair
  const sessionSummaryOutcome = evaluateSummaryRepair(
    activity,
    cleanStartMs,
    cleanEndMs,
    {
      removedLeading: removedLeadingActivity,
      removedTrailing: removedTrailingActivity,
      removedAny: removedAnyActivity,
      clampedAny: clampedTimestampCount > 0,
      clampedLeading: Boolean(keptRecords[0]?.clamped),
      config,
    }
  );

  let repairedSessionCount = 0;
  if (sessionSummaryOutcome.modified) {
    repairedSessionCount = 1;
    repairs.push({
      kind: "session_summary_repaired",
      activityIndex,
      count: 1,
      message: `Repaired contaminated summary timestamps/duration on activity ${activityIndex}.`,
      details: sessionSummaryOutcome.details,
    });
  }

  // Recompute recoveryHeartRate.dropBpm if trailing records were removed or clamped
  // so that corrupt trailing records (e.g. a 2038 outlier with no HR) do not void the
  // 60-second end-of-activity heart-rate lookback window.
  let repairedRecoveryHeartRate = activity.recoveryHeartRate;
  let recoveryHeartRateRepaired = false;
  const trailingChanged =
    removedTrailingActivity || Boolean(keptRecords.at(-1)?.clamped);
  if (trailingChanged && activity.recoveryHeartRate) {
    let cleanEndHeartRate: number | undefined;
    for (let i = keptRecords.length - 1; i >= 0; i--) {
      const entry = keptRecords[i];
      if (cleanEndMs - entry.effectiveMs! > RECOVERY_HR_END_LOOKBACK_MS) {
        break;
      }
      const hr = entry.record.heartRate;
      if (
        typeof hr === "number" &&
        Number.isFinite(hr) &&
        hr >= RECOVERY_HR_MIN_BPM &&
        hr <= RECOVERY_HR_MAX_BPM
      ) {
        cleanEndHeartRate = hr;
        break;
      }
    }
    const nextDropBpm =
      cleanEndHeartRate !== undefined &&
      cleanEndHeartRate >= activity.recoveryHeartRate.bpm
        ? Math.round(cleanEndHeartRate - activity.recoveryHeartRate.bpm)
        : undefined;
    if (nextDropBpm !== activity.recoveryHeartRate.dropBpm) {
      const { dropBpm: _previousDropBpm, ...restRecovery } =
        activity.recoveryHeartRate;
      repairedRecoveryHeartRate =
        nextDropBpm === undefined
          ? restRecovery
          : { ...restRecovery, dropBpm: nextDropBpm };
      recoveryHeartRateRepaired = true;
    }
  }

  const activityModified =
    anyLapModified ||
    sessionSummaryOutcome.modified ||
    recoveryHeartRateRepaired ||
    removedAnyActivity ||
    clampedTimestampCount > 0;

  if (!activityModified) {
    return {
      activity,
      modified: false,
      inputRecordCount,
      outputRecordCount: keptRecords.length,
      invalidTimestampRemovedCount: 0,
      outlierSegmentRemovedCount: 0,
      duplicateBackwardRemovedCount: 0,
      clampedTimestampCount: 0,
      repairedSessionCount: 0,
      repairedLapCount: 0,
      repairs,
      cleanStartMs,
      cleanEndMs,
    };
  }

  const updatedActivity: ActivityType = {
    ...activity,
    laps: nextLaps,
    ...(nextLaps.length !== sourceLaps.length && activity.numLaps !== undefined
      ? { numLaps: nextLaps.length }
      : {}),
    ...(sessionSummaryOutcome.startTimeRepaired
      ? { startTime: sessionSummaryOutcome.repairedStartTime }
      : {}),
    ...(sessionSummaryOutcome.timestampRepaired
      ? { timestamp: sessionSummaryOutcome.repairedTimestamp }
      : {}),
    ...(sessionSummaryOutcome.endTimeRepaired
      ? { endTime: sessionSummaryOutcome.repairedEndTime }
      : {}),
    ...(sessionSummaryOutcome.elapsedRepaired
      ? { totalElapsedTime: sessionSummaryOutcome.repairedElapsedTime }
      : {}),
    ...(recoveryHeartRateRepaired
      ? { recoveryHeartRate: repairedRecoveryHeartRate }
      : {}),
  };

  return {
    activity: updatedActivity,
    modified: true,
    inputRecordCount,
    outputRecordCount: keptRecords.length,
    invalidTimestampRemovedCount,
    outlierSegmentRemovedCount,
    duplicateBackwardRemovedCount,
    clampedTimestampCount,
    repairedSessionCount,
    repairedLapCount,
    repairs,
    cleanStartMs,
    cleanEndMs,
  };
}

/**
 * Sanitizes corrupt hardware timestamps (cold-start RTC jumps, FIT epoch-0 /
 * future sentinels, mid-stream backward steps) across all activities in a
 * canonical `FileType`, and repairs contaminated session/lap summaries.
 *
 * Pure function: does not mutate the input `FileType`.
 */
export function sanitizeActivityTimestamps(
  activityFile: FileType,
  options?: boolean | TimestampSanitizationOptions
): TimestampSanitizationResult {
  const config = resolveConfig(options);
  const inputRecordCount = countAllActivityRecords(activityFile);

  if (!config.enabled) {
    return {
      activity: activityFile,
      report: {
        enabled: false,
        modified: false,
        inputRecordCount,
        outputRecordCount: inputRecordCount,
        removedRecordCount: 0,
        invalidTimestampRemovedCount: 0,
        outlierSegmentRemovedCount: 0,
        duplicateBackwardRemovedCount: 0,
        clampedTimestampCount: 0,
        repairedSessionCount: 0,
        repairedLapCount: 0,
        referenceNow: new Date(config.referenceNowMs),
        repairs: [],
      },
    };
  }

  const sourceActivities = activityFile.activities ?? [];
  if (sourceActivities.length === 0) {
    return {
      activity: activityFile,
      report: {
        enabled: true,
        modified: false,
        inputRecordCount: 0,
        outputRecordCount: 0,
        removedRecordCount: 0,
        invalidTimestampRemovedCount: 0,
        outlierSegmentRemovedCount: 0,
        duplicateBackwardRemovedCount: 0,
        clampedTimestampCount: 0,
        repairedSessionCount: 0,
        repairedLapCount: 0,
        referenceNow: new Date(config.referenceNowMs),
        repairs: [],
      },
    };
  }

  let anyModified = false;
  let totalOutput = 0;
  let invalidTimestampRemovedCount = 0;
  let outlierSegmentRemovedCount = 0;
  let duplicateBackwardRemovedCount = 0;
  let clampedTimestampCount = 0;
  let repairedSessionCount = 0;
  let repairedLapCount = 0;
  const repairs: TimestampSanitizationRepair[] = [];

  const nextActivities = sourceActivities.map((activity, index) => {
    const outcome = sanitizeSingleActivity(activity, index, config);
    if (outcome.modified) anyModified = true;
    totalOutput += outcome.outputRecordCount;
    invalidTimestampRemovedCount += outcome.invalidTimestampRemovedCount;
    outlierSegmentRemovedCount += outcome.outlierSegmentRemovedCount;
    duplicateBackwardRemovedCount += outcome.duplicateBackwardRemovedCount;
    clampedTimestampCount += outcome.clampedTimestampCount;
    repairedSessionCount += outcome.repairedSessionCount;
    repairedLapCount += outcome.repairedLapCount;
    repairs.push(...outcome.repairs);
    return outcome.activity;
  });

  const removedRecordCount = inputRecordCount - totalOutput;
  const report: TimestampSanitizationReport = {
    enabled: true,
    modified: anyModified,
    inputRecordCount,
    outputRecordCount: totalOutput,
    removedRecordCount,
    invalidTimestampRemovedCount,
    outlierSegmentRemovedCount,
    duplicateBackwardRemovedCount,
    clampedTimestampCount,
    repairedSessionCount,
    repairedLapCount,
    referenceNow: new Date(config.referenceNowMs),
    repairs,
  };

  if (!anyModified) {
    return { activity: activityFile, report };
  }

  const sanitizedFile: FileType = {
    ...activityFile,
    metadata: {
      originType: activityFile.metadata?.originType ?? "FIT",
      ...activityFile.metadata,
      timestampSanitization: report,
    },
    activities: nextActivities,
  };

  return { activity: sanitizedFile, report };
}

/**
 * Re-anchors `TrackDocumentMetadata.createdAt` when timestamp sanitization
 * repaired the leading activity's start time and `createdAt` was contaminated.
 */
export function sanitizeDocumentMetadataCreatedAt(
  metadata: TrackDocumentMetadata,
  sanitizedActivity: FileType,
  report: TimestampSanitizationReport,
  options?: boolean | TimestampSanitizationOptions
): { metadata: TrackDocumentMetadata; activity: FileType } {
  if (!report.enabled || !metadata.createdAt) {
    return { metadata, activity: sanitizedActivity };
  }

  const firstActivity = sanitizedActivity.activities?.[0];
  const anchorStart = firstActivity?.startTime;
  if (!(anchorStart instanceof Date) || !Number.isFinite(anchorStart.valueOf())) {
    return { metadata, activity: sanitizedActivity };
  }

  const config = resolveConfig(options);
  const createdClass = classifyTimestamp(
    metadata.createdAt,
    config.minValidMs,
    config.maxValidMs
  );
  const anchorMs = anchorStart.valueOf();
  const createdInvalid = createdClass.kind !== "valid";
  const createdContaminatedAfterRepair =
    report.modified &&
    createdClass.kind === "valid" &&
    Math.abs(anchorMs - createdClass.ms) > config.segmentGapThresholdMs;

  if (!createdInvalid && !createdContaminatedAfterRepair) {
    return { metadata, activity: sanitizedActivity };
  }

  const repairedCreatedAt = new Date(anchorMs);
  report.modified = true;
  report.repairs.push({
    kind: "metadata_created_at_repaired",
    count: 1,
    message: "Repaired contaminated document metadata createdAt timestamp.",
    details: {
      previousCreatedAt:
        createdClass.kind === "valid" ||
        createdClass.kind === "before_min" ||
        createdClass.kind === "after_max"
          ? new Date(createdClass.ms).toISOString()
          : null,
      repairedCreatedAt: repairedCreatedAt.toISOString(),
    },
  });

  const nextActivity: FileType = {
    ...sanitizedActivity,
    metadata: {
      originType: sanitizedActivity.metadata?.originType ?? "FIT",
      ...sanitizedActivity.metadata,
      timestampSanitization: report,
    },
  };

  return {
    metadata: {
      ...metadata,
      createdAt: repairedCreatedAt,
    },
    activity: nextActivity,
  };
}

export function formatSanitizationSummaryWarning(
  report: TimestampSanitizationReport
): string | undefined {
  if (!report.modified) return undefined;
  const parts: string[] = [];
  if (report.removedRecordCount > 0) {
    parts.push(`removed ${report.removedRecordCount} corrupt record(s)`);
  }
  if (report.clampedTimestampCount > 0) {
    parts.push(`adjusted ${report.clampedTimestampCount} non-monotonic timestamp(s)`);
  }
  if (report.repairedSessionCount > 0) {
    parts.push(`repaired ${report.repairedSessionCount} session summary(s)`);
  }
  if (report.repairedLapCount > 0) {
    parts.push(`repaired ${report.repairedLapCount} lap summary(s)`);
  }
  if (parts.length === 0) {
    parts.push("repaired document metadata timestamp");
  }
  return `Timestamp sanitization ${parts.join(", ")}.`;
}
