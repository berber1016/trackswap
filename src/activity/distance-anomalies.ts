import type { TrackDocument } from "../document.js";
import type {
  ActivityLapType,
  ActivityRecordType,
  ActivityType,
  FileType,
} from "../types.js";

export type DistanceAnomalySportCategory =
  | "running"
  | "walking"
  | "swimming"
  | "cycling"
  | "other";

export type DistanceAnomalyKind =
  | "distance_jump"
  | "tunnel_catchup"
  | "backward_step";

export const SPORT_MAX_PLAUSIBLE_SPEED_MPS: Readonly<
  Record<DistanceAnomalySportCategory, number>
> = {
  running: 12.5,
  walking: 5.5,
  swimming: 4.0,
  cycling: 38.0,
  other: 45.0,
};

export interface DistanceAnomalyDetectionOptions {
  /** Enable or disable read-only distance anomaly diagnostics. Defaults to `true`. */
  enabled?: boolean;
  /** Override sport-based physical speed cap in m/s. */
  maxPlausibleSpeedMps?: number;
}

export interface DistanceAnomalyRepairOptions
  extends DistanceAnomalyDetectionOptions {
  /**
   * Smooth per-record `distance` across `tunnel_catchup` windows proportionally
   * to `speed * dt` while preserving the exact total window delta.
   * Defaults to `true`.
   */
  smoothTunnelCatchups?: boolean;
}

export interface DistanceAnomalyEvent {
  kind: DistanceAnomalyKind;
  activityIndex: number;
  /** Flattened stream index of the jump or backward-step record. */
  recordIndex: number;
  /** Inclusive start index of the anomaly window in the flattened stream. */
  windowStartIndex: number;
  /** Inclusive end index of the anomaly window in the flattened stream. */
  windowEndIndex: number;
  /** Lap index owning `recordIndex`. */
  lapIndex: number;
  /** Distinct lap indices overlapped by `[windowStartIndex..windowEndIndex]`. */
  affectedLapIndices: number[];
  timestamp?: Date;
  dtSeconds: number;
  rawStepDeltaMeters: number;
  impliedSpeedMps: number;
  rawWindowDeltaMeters: number;
  expectedWindowDeltaMeters: number;
  /** Phantom distance inflation in meters (`0` for `tunnel_catchup` and `backward_step`). */
  excessMeters: number;
  message: string;
}

export interface DistanceAnomalyLapImpact {
  activityIndex: number;
  lapIndex: number;
  originalDistanceMeters: number;
  estimatedCleanDistanceMeters: number;
  estimatedInflationMeters: number;
  repairedDistanceMeters?: number;
  jumpCount: number;
  backwardStepCount: number;
}

export interface DistanceAnomalyDiagnostics {
  enabled: boolean;
  /**
   * True when at least one `distance_jump` or `backward_step` was detected.
   * Clean `tunnel_catchup` events alone leave `detected === false`.
   */
  detected: boolean;
  repaired: boolean;
  sportCategory: DistanceAnomalySportCategory;
  maxPlausibleSpeedMps: number;
  speedCalibrationFactor: number;
  originalTotalDistanceMeters: number;
  estimatedCleanTotalDistanceMeters: number;
  estimatedInflationMeters: number;
  repairedTotalDistanceMeters?: number;
  jumpCount: number;
  tunnelCatchupCount: number;
  backwardStepCount: number;
  anomalies: DistanceAnomalyEvent[];
  lapImpacts: DistanceAnomalyLapImpact[];
}

export interface DistanceAnomalyRepairFileResult {
  activity: FileType;
  diagnostics: DistanceAnomalyDiagnostics;
}

interface ResolvedDetectionConfig {
  enabled: boolean;
  maxPlausibleSpeedOverride?: number;
  smoothTunnelCatchups: boolean;
}

interface FlatDistanceRecord {
  lapArrayIndex: number;
  recordArrayIndex: number;
  streamIndex: number;
  record: ActivityRecordType;
  timeMs?: number;
  distance?: number;
  speed?: number;
}

interface WindowAnomalyInternal {
  kind: "distance_jump" | "tunnel_catchup";
  jumpIndex: number;
  baseIndex: number;
  spanStart: number;
  wStart: number;
  wEnd: number;
  dtSeconds: number;
  rawStepDelta: number;
  impliedSpeed: number;
  rawWindowDelta: number;
  expectedWindowDelta: number;
  expectedSteps: number[];
  excessMeters: number;
}

interface BackwardStepInternal {
  index: number;
  prevFiniteIndex: number;
  nextFiniteIndex: number;
  dtSeconds: number;
  rawStepDelta: number;
  isSinglePointDip: boolean;
  expectedStep: number;
}

const SHORT_INTERVAL_MAX_SECONDS = 5;
const SHORT_INTERVAL_MIN_JUMP_METERS = 25;
const SHORT_INTERVAL_MULTIPLIER = 1.5;
const PRE_STUCK_WINDOW_MAX_SECONDS = 120;
const POST_STUCK_WINDOW_MAX_SECONDS = 20;
const STUCK_PRE_RATIO_THRESHOLD = 0.55;
const STUCK_POST_RATIO_THRESHOLD = 0.45;
const STUCK_MIN_SPEED_MPS = 0.5;
const CALIBRATION_MIN_SAMPLES = 30;
const CALIBRATION_MIN_CLAMP = 0.8;
const CALIBRATION_MAX_CLAMP = 1.25;
const BACKWARD_STEP_THRESHOLD_METERS = -0.05;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function isTrackDocument(
  input: TrackDocument | FileType
): input is TrackDocument {
  return (
    typeof input === "object" &&
    input !== null &&
    "schemaVersion" in input &&
    "facets" in input
  );
}

function resolveDetectionConfig(
  options?: boolean | DistanceAnomalyDetectionOptions | DistanceAnomalyRepairOptions
): ResolvedDetectionConfig {
  if (typeof options === "boolean") {
    return {
      enabled: options,
      smoothTunnelCatchups: true,
    };
  }
  const opts = options ?? {};
  const override =
    typeof opts.maxPlausibleSpeedMps === "number" &&
    Number.isFinite(opts.maxPlausibleSpeedMps) &&
    opts.maxPlausibleSpeedMps > 0
      ? opts.maxPlausibleSpeedMps
      : undefined;
  return {
    enabled: opts.enabled ?? true,
    maxPlausibleSpeedOverride: override,
    smoothTunnelCatchups:
      (opts as DistanceAnomalyRepairOptions).smoothTunnelCatchups ?? true,
  };
}

export function classifySportCategory(
  sport?: string,
  subSport?: string
): DistanceAnomalySportCategory {
  const s = `${sport ?? ""}`.trim().toLowerCase();
  const sub = `${subSport ?? ""}`.trim().toLowerCase();
  const combined = `${s} ${sub}`;

  // Check motorized / snow / watercraft "other" sports before cycling/running
  // so e.g. "motorcycling" never matches "cycl", and "alpine_skiing / trail"
  // or "cross_country_skiing / track" never matches "running".
  if (
    s.includes("ski") ||
    s.includes("snowboard") ||
    s.includes("motor") ||
    s.includes("driv") ||
    s.includes("sail") ||
    s.includes("surf") ||
    s.includes("kayak") ||
    s.includes("row")
  ) {
    return "other";
  }
  if (
    s.includes("cycl") ||
    s.includes("bik") ||
    combined.includes("cycling") ||
    combined.includes("biking") ||
    combined.includes("mtb") ||
    combined.includes("gravel") ||
    combined.includes("ebike") ||
    combined.includes("indoor_cycling")
  ) {
    return "cycling";
  }
  if (s.includes("swim") || combined.includes("swimming")) {
    return "swimming";
  }
  if (
    s.includes("walk") ||
    s.includes("hik") ||
    combined.includes("walking") ||
    combined.includes("hiking")
  ) {
    return "walking";
  }
  const allowRunningSubSportHint =
    s === "" ||
    s === "generic" ||
    s === "running" ||
    s === "fitness_equipment" ||
    s === "fitnessequipment";
  if (
    s.includes("run") ||
    s.includes("jog") ||
    (allowRunningSubSportHint &&
      (sub.includes("running") ||
        sub.includes("treadmill") ||
        sub.includes("track") ||
        sub.includes("trail")))
  ) {
    return "running";
  }
  return "other";
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function getRecordSpeed(record: ActivityRecordType): number | undefined {
  const raw = record.enhancedSpeed ?? record.speed;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

function getRecordDistance(record: ActivityRecordType): number | undefined {
  const raw = record.distance;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function getRecordTimeMs(record: ActivityRecordType): number | undefined {
  const raw = record.timestamp;
  if (raw instanceof Date) {
    const ms = raw.valueOf();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function getIntervalDtSeconds(
  entries: FlatDistanceRecord[],
  fromIndex: number,
  toIndex: number
): number {
  const curr = entries[toIndex]?.timeMs;
  const prev = entries[fromIndex]?.timeMs;
  if (curr === undefined || prev === undefined) return 0;
  return (curr - prev) / 1000;
}

function getStepDtSeconds(
  entries: FlatDistanceRecord[],
  index: number
): number {
  return getIntervalDtSeconds(entries, index - 1, index);
}

function isCandidateJump(
  entries: FlatDistanceRecord[],
  index: number,
  prevFiniteIdx: number,
  maxPlausibleSpeedMps: number
): boolean {
  if (index <= 0 || prevFiniteIdx < 0) return false;
  const distCurr = entries[index].distance;
  const distPrev = entries[prevFiniteIdx].distance;
  if (distCurr === undefined || distPrev === undefined) return false;
  const dt = getIntervalDtSeconds(entries, prevFiniteIdx, index);
  if (dt <= 0) return false;
  const dd = distCurr - distPrev;
  if (dd <= 0) return false;
  const impliedSpeed = dd / dt;
  if (impliedSpeed <= maxPlausibleSpeedMps) return false;
  if (dt <= SHORT_INTERVAL_MAX_SECONDS) {
    return (
      dd >=
      Math.max(
        SHORT_INTERVAL_MIN_JUMP_METERS,
        maxPlausibleSpeedMps * dt * SHORT_INTERVAL_MULTIPLIER
      )
    );
  }
  return true;
}

function computeSpeedCalibrationFactor(
  entries: FlatDistanceRecord[],
  candidateJumpSet: Set<number>
): number {
  const ratios: number[] = [];
  for (let i = 1; i < entries.length; i++) {
    if (candidateJumpSet.has(i)) continue;
    const dCurr = entries[i].distance;
    const dPrev = entries[i - 1].distance;
    const speed = entries[i].speed;
    if (dCurr === undefined || dPrev === undefined || speed === undefined) {
      continue;
    }
    const dt = getStepDtSeconds(entries, i);
    if (dt <= 0 || dt > 2) continue;
    const dd = dCurr - dPrev;
    if (dd < BACKWARD_STEP_THRESHOLD_METERS) continue;
    if (speed < 0.8) continue;
    const expected = speed * dt;
    if (dd > 0.3 * expected && dd < 1.8 * expected) {
      ratios.push(dd / expected);
    }
  }
  if (ratios.length < CALIBRATION_MIN_SAMPLES) return 1.0;
  const rawMedian = median(ratios);
  return round4(
    Math.min(CALIBRATION_MAX_CLAMP, Math.max(CALIBRATION_MIN_CLAMP, rawMedian))
  );
}

function computeLocalCleanPaceMps(
  entries: FlatDistanceRecord[],
  wStart: number,
  wEnd: number,
  candidateJumpSet: Set<number>,
  maxPlausibleSpeedMps: number
): number {
  const paces: number[] = [];
  const searchStart = Math.max(1, wStart - 60);
  const searchEnd = Math.min(entries.length - 1, wEnd + 60);
  for (let i = searchStart; i <= searchEnd; i++) {
    if (i >= wStart && i <= wEnd) continue;
    if (candidateJumpSet.has(i)) continue;
    const dCurr = entries[i].distance;
    const dPrev = entries[i - 1].distance;
    if (dCurr === undefined || dPrev === undefined) continue;
    const dt = getStepDtSeconds(entries, i);
    if (dt <= 0 || dt > SHORT_INTERVAL_MAX_SECONDS) continue;
    const dd = dCurr - dPrev;
    if (dd < 0) continue;
    const pace = dd / dt;
    if (pace <= maxPlausibleSpeedMps) {
      paces.push(pace);
    }
  }
  return paces.length > 0 ? median(paces) : 0;
}

interface ActivityAnalysis {
  sportCategory: DistanceAnomalySportCategory;
  maxPlausibleSpeedMps: number;
  speedCalibrationFactor: number;
  originalTotalDistanceMeters: number;
  estimatedCleanTotalDistanceMeters: number;
  estimatedInflationMeters: number;
  repairedTotalDistanceMeters?: number;
  jumpCount: number;
  tunnelCatchupCount: number;
  backwardStepCount: number;
  anomalies: DistanceAnomalyEvent[];
  lapImpacts: DistanceAnomalyLapImpact[];
  repairedActivity: ActivityType;
  repaired: boolean;
}

function analyzeSingleActivity(
  activity: ActivityType,
  activityIndex: number,
  config: ResolvedDetectionConfig,
  applyRepair: boolean
): ActivityAnalysis {
  const sportCategory = classifySportCategory(
    activity.sport,
    activity.subSport
  );
  const maxPlausibleSpeedMps =
    config.maxPlausibleSpeedOverride ??
    SPORT_MAX_PLAUSIBLE_SPEED_MPS[sportCategory];

  const sourceLaps = activity.laps ?? [];
  const entries: FlatDistanceRecord[] = [];
  const lapRanges: Array<{
    lapArrayIndex: number;
    startIndex: number;
    endIndex: number;
  }> = [];

  let streamIndex = 0;
  for (let lapIdx = 0; lapIdx < sourceLaps.length; lapIdx++) {
    const lapRecords = sourceLaps[lapIdx]?.records ?? [];
    const startIndex = streamIndex;
    for (let recIdx = 0; recIdx < lapRecords.length; recIdx++) {
      const record = lapRecords[recIdx];
      entries.push({
        lapArrayIndex: lapIdx,
        recordArrayIndex: recIdx,
        streamIndex: streamIndex++,
        record,
        timeMs: getRecordTimeMs(record),
        distance: getRecordDistance(record),
        speed: getRecordSpeed(record),
      });
    }
    lapRanges.push({
      lapArrayIndex: lapIdx,
      startIndex,
      endIndex: streamIndex - 1,
    });
  }

  let firstFiniteDist: number | undefined;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].distance !== undefined) {
      firstFiniteDist = entries[i].distance;
      break;
    }
  }
  let lastFiniteDist: number | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].distance !== undefined) {
      lastFiniteDist = entries[i].distance;
      break;
    }
  }
  const rawRecordTotal =
    firstFiniteDist !== undefined && lastFiniteDist !== undefined
      ? Math.max(0, lastFiniteDist - (firstFiniteDist < 10 ? 0 : firstFiniteDist))
      : 0;
  const originalTotalDistanceMeters = round2(
    typeof activity.totalDistance === "number" &&
      Number.isFinite(activity.totalDistance)
      ? activity.totalDistance
      : rawRecordTotal
  );

  if (entries.length < 2) {
    return {
      sportCategory,
      maxPlausibleSpeedMps,
      speedCalibrationFactor: 1.0,
      originalTotalDistanceMeters,
      estimatedCleanTotalDistanceMeters: originalTotalDistanceMeters,
      estimatedInflationMeters: 0,
      jumpCount: 0,
      tunnelCatchupCount: 0,
      backwardStepCount: 0,
      anomalies: [],
      lapImpacts: [],
      repairedActivity: activity,
      repaired: false,
    };
  }

  // Precompute nearest preceding/following finite distance index for every entry
  // so single `distance: undefined` gaps never blind jump or backward-step detection.
  const prevFiniteIndex = new Int32Array(entries.length).fill(-1);
  let lastSeenFinite = -1;
  for (let i = 0; i < entries.length; i++) {
    prevFiniteIndex[i] = lastSeenFinite;
    if (entries[i].distance !== undefined) lastSeenFinite = i;
  }
  const nextFiniteIndex = new Int32Array(entries.length).fill(-1);
  let nextSeenFinite = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    nextFiniteIndex[i] = nextSeenFinite;
    if (entries[i].distance !== undefined) nextSeenFinite = i;
  }

  // 1. Identify candidate forward distance jumps
  const candidateJumps: number[] = [];
  for (let i = 1; i < entries.length; i++) {
    if (isCandidateJump(entries, i, prevFiniteIndex[i], maxPlausibleSpeedMps)) {
      candidateJumps.push(i);
    }
  }
  const candidateJumpSet = new Set(candidateJumps);

  // 2. Self-calibrating dd / (speed * dt) scale factor
  const speedCalibrationFactor = computeSpeedCalibrationFactor(
    entries,
    candidateJumpSet
  );

  // 3. Build non-overlapping stuck-GPS windows around each candidate jump and classify
  const isStuckTick = (
    k: number,
    ratioThreshold: number
  ): boolean => {
    if (k <= 0 || k >= entries.length) return false;
    if (candidateJumpSet.has(k)) return false;
    const dCurr = entries[k].distance;
    const dPrev = entries[k - 1].distance;
    const speed = entries[k].speed;
    if (dCurr === undefined || dPrev === undefined || speed === undefined) {
      return false;
    }
    const dt = getStepDtSeconds(entries, k);
    if (dt <= 0 || dt > SHORT_INTERVAL_MAX_SECONDS) return false;
    const dd = dCurr - dPrev;
    if (dd < BACKWARD_STEP_THRESHOLD_METERS) return false;
    return (
      speed > STUCK_MIN_SPEED_MPS &&
      dd < ratioThreshold * speedCalibrationFactor * speed * dt
    );
  };

  const windowAnomalies: WindowAnomalyInternal[] = [];
  const coveredByWindow = new Set<number>();
  let prevWindowEnd = 0;

  for (let idx = 0; idx < candidateJumps.length; idx++) {
    const j = candidateJumps[idx];
    if (j <= prevWindowEnd) continue;
    const nextCandidate =
      idx + 1 < candidateJumps.length ? candidateJumps[idx + 1] : entries.length;

    // Scan backwards for preceding stuck/creeping GPS window (up to 120s)
    let wStart = j;
    const jumpTimeMs = entries[j].timeMs;
    let noiseBridgeUsed = false;
    for (let k = j - 1; k >= 1 && k > prevWindowEnd; k--) {
      if (candidateJumpSet.has(k)) break;
      const prevTimeMs = entries[k - 1].timeMs;
      if (
        jumpTimeMs !== undefined &&
        prevTimeMs !== undefined &&
        (jumpTimeMs - prevTimeMs) / 1000 > PRE_STUCK_WINDOW_MAX_SECONDS
      ) {
        break;
      }
      const dt = getStepDtSeconds(entries, k);
      if (dt <= 0 || dt > SHORT_INTERVAL_MAX_SECONDS) break;
      const dCurr = entries[k].distance;
      const dPrev = entries[k - 1].distance;
      if (dCurr === undefined || dPrev === undefined) break;
      const dd = dCurr - dPrev;
      if (dd < BACKWARD_STEP_THRESHOLD_METERS) break;

      if (isStuckTick(k, STUCK_PRE_RATIO_THRESHOLD)) {
        wStart = k;
        continue;
      }

      // Allow at most 1 brief noise tick if immediately preceded by >= 2 stuck ticks
      // (never bridge across a lap boundary on a non-stuck tick, or across normal-speed ticks >= 0.85).
      const sp = entries[k].speed;
      if (
        !noiseBridgeUsed &&
        entries[k].lapArrayIndex === entries[j].lapArrayIndex &&
        entries[k - 1]?.lapArrayIndex === entries[j].lapArrayIndex &&
        sp !== undefined &&
        sp > STUCK_MIN_SPEED_MPS &&
        dd >= 0 &&
        dd < 0.85 * speedCalibrationFactor * sp * dt &&
        k - 1 > prevWindowEnd &&
        k - 2 > prevWindowEnd &&
        isStuckTick(k - 1, STUCK_PRE_RATIO_THRESHOLD) &&
        isStuckTick(k - 2, STUCK_PRE_RATIO_THRESHOLD)
      ) {
        noiseBridgeUsed = true;
        wStart = k - 1;
        k--; // k-1 already confirmed stuck
        continue;
      }
      break;
    }

    // Scan forwards for immediately following stuck tail (up to 20s)
    let wEnd = j;
    let postNoiseBridgeUsed = false;
    for (let k = j + 1; k < nextCandidate; k++) {
      const kTimeMs = entries[k].timeMs;
      if (
        jumpTimeMs !== undefined &&
        kTimeMs !== undefined &&
        (kTimeMs - jumpTimeMs) / 1000 > POST_STUCK_WINDOW_MAX_SECONDS
      ) {
        break;
      }
      if (isStuckTick(k, STUCK_POST_RATIO_THRESHOLD)) {
        wEnd = k;
        continue;
      }
      // Allow at most 1 brief noise tick if immediately followed by >= 2 stuck ticks
      // within the same lap and within the 20s post-jump window.
      const dtK = getStepDtSeconds(entries, k);
      const dCurr = entries[k].distance;
      const dPrev = entries[k - 1].distance;
      const sp = entries[k].speed;
      if (
        !postNoiseBridgeUsed &&
        entries[k].lapArrayIndex === entries[j].lapArrayIndex &&
        k + 2 < nextCandidate &&
        entries[k + 1].lapArrayIndex === entries[j].lapArrayIndex &&
        entries[k + 2].lapArrayIndex === entries[j].lapArrayIndex &&
        dtK > 0 &&
        dtK <= SHORT_INTERVAL_MAX_SECONDS &&
        dCurr !== undefined &&
        dPrev !== undefined &&
        sp !== undefined &&
        sp > STUCK_MIN_SPEED_MPS &&
        dCurr - dPrev >= 0 &&
        dCurr - dPrev < 1.15 * speedCalibrationFactor * sp * dtK &&
        isStuckTick(k + 1, STUCK_POST_RATIO_THRESHOLD) &&
        isStuckTick(k + 2, STUCK_POST_RATIO_THRESHOLD)
      ) {
        postNoiseBridgeUsed = true;
        wEnd = k + 1;
        k++; // k+1 already confirmed stuck
        continue;
      }
      break;
    }

    const baseIndex = prevFiniteIndex[wStart];
    if (baseIndex < 0 || baseIndex < prevWindowEnd) continue;
    const baseDist = entries[baseIndex].distance;
    const endDist = entries[wEnd].distance;
    if (baseDist === undefined || endDist === undefined) continue;
    const spanStart = baseIndex + 1;

    const rawWindowDelta = endDist - baseDist;
    const localPaceFallback = computeLocalCleanPaceMps(
      entries,
      spanStart,
      wEnd,
      candidateJumpSet,
      maxPlausibleSpeedMps
    );

    const expectedSteps: number[] = [];
    let speedCoveredSteps = 0;
    for (let k = spanStart; k <= wEnd; k++) {
      const dt = Math.max(0, getStepDtSeconds(entries, k));
      const sp = entries[k].speed;
      if (sp !== undefined && sp <= maxPlausibleSpeedMps) {
        speedCoveredSteps++;
        expectedSteps.push(speedCalibrationFactor * sp * dt);
      } else {
        expectedSteps.push(localPaceFallback * dt);
      }
    }
    const expectedWindowDelta = expectedSteps.reduce((acc, v) => acc + v, 0);
    const windowLength = wEnd - spanStart + 1;
    const jumpSpeed = entries[j].speed;
    const hasSpeedCoverage =
      jumpSpeed !== undefined &&
      jumpSpeed <= maxPlausibleSpeedMps &&
      speedCoveredSteps >= windowLength * 0.5;

    const jumpPrevIdx = prevFiniteIndex[j];
    const dtJump = getIntervalDtSeconds(entries, jumpPrevIdx, j);
    const rawStepDelta = entries[j].distance! - entries[jumpPrevIdx].distance!;
    const impliedSpeed = dtJump > 0 ? rawStepDelta / dtJump : 0;

    // Discriminate legitimate tunnel catch-up vs phantom distance jump
    const isTunnelCatchup =
      wStart < j &&
      hasSpeedCoverage &&
      rawWindowDelta <= expectedWindowDelta * 1.35 + 15 &&
      rawWindowDelta >= expectedWindowDelta * 0.65 - 15;

    if (isTunnelCatchup) {
      windowAnomalies.push({
        kind: "tunnel_catchup",
        jumpIndex: j,
        baseIndex,
        spanStart,
        wStart,
        wEnd,
        dtSeconds: dtJump,
        rawStepDelta,
        impliedSpeed,
        rawWindowDelta,
        expectedWindowDelta,
        expectedSteps,
        excessMeters: 0,
      });
      for (let k = spanStart; k <= wEnd; k++) coveredByWindow.add(k);
      prevWindowEnd = wEnd;
      continue;
    }

    const rawExcess = rawWindowDelta - expectedWindowDelta;
    if (rawExcess > 15 || (wStart === j && rawStepDelta > maxPlausibleSpeedMps * dtJump)) {
      windowAnomalies.push({
        kind: "distance_jump",
        jumpIndex: j,
        baseIndex,
        spanStart,
        wStart,
        wEnd,
        dtSeconds: dtJump,
        rawStepDelta,
        impliedSpeed,
        rawWindowDelta,
        expectedWindowDelta,
        expectedSteps,
        excessMeters: Math.max(0, rawExcess),
      });
      for (let k = spanStart; k <= wEnd; k++) coveredByWindow.add(k);
      prevWindowEnd = wEnd;
    }
  }

  // 4. Detect backward distance steps outside jump/catch-up windows
  const backwardSteps: BackwardStepInternal[] = [];
  for (let i = 1; i < entries.length; i++) {
    if (coveredByWindow.has(i)) continue;
    const dCurr = entries[i].distance;
    const prevIdx = prevFiniteIndex[i];
    if (dCurr === undefined || prevIdx < 0) continue;
    const dPrev = entries[prevIdx].distance!;
    const dd = dCurr - dPrev;
    if (dd < BACKWARD_STEP_THRESHOLD_METERS) {
      const dt = Math.max(0, getIntervalDtSeconds(entries, prevIdx, i));
      const nextIdx = nextFiniteIndex[i];
      const dNext = nextIdx >= 0 ? entries[nextIdx].distance : undefined;
      const isSinglePointDip = dNext !== undefined && dNext >= dPrev;
      const sp = entries[i].speed;
      const expectedStep =
        sp !== undefined && sp <= maxPlausibleSpeedMps
          ? speedCalibrationFactor * sp * dt
          : 0;
      backwardSteps.push({
        index: i,
        prevFiniteIndex: prevIdx,
        nextFiniteIndex: nextIdx,
        dtSeconds: dt,
        rawStepDelta: dd,
        isSinglePointDip,
        expectedStep,
      });
    }
  }

  const jumpCount = windowAnomalies.filter(
    (w) => w.kind === "distance_jump"
  ).length;
  const tunnelCatchupCount = windowAnomalies.filter(
    (w) => w.kind === "tunnel_catchup"
  ).length;
  const backwardStepCount = backwardSteps.length;

  // 5. Simulate repaired distance trajectory (used both for accurate clean estimates
  //    in diagnostic-only mode and for record mutation in opt-in repair mode).
  const windowByStart = new Map<number, WindowAnomalyInternal>();
  for (const w of windowAnomalies) windowByStart.set(w.spanStart, w);
  const backwardByIndex = new Map<number, BackwardStepInternal>();
  for (const b of backwardSteps) backwardByIndex.set(b.index, b);

  const repairedDistances: Array<number | undefined> = entries.map(
    (e) => e.distance
  );
  const modifiedFlags = new Uint8Array(entries.length);
  let modifiedRecordCount = 0;
  const markModified = (idx: number) => {
    if (modifiedFlags[idx] === 0) {
      modifiedFlags[idx] = 1;
      modifiedRecordCount++;
    }
  };

  let cumulativeShift = 0;
  let lastCleanDist: number | undefined = repairedDistances[0];

  for (let i = 1; i < entries.length; i++) {
    const win = windowByStart.get(i);
    if (win) {
      const base = lastCleanDist ?? entries[win.baseIndex].distance ?? 0;
      if (win.kind === "distance_jump") {
        let running = base;
        for (let k = win.spanStart; k <= win.wEnd; k++) {
          running += Math.max(0, win.expectedSteps[k - win.spanStart]);
          if (entries[k].distance !== undefined) {
            repairedDistances[k] = round2(running);
            markModified(k);
          }
        }
        // Re-anchor shift directly from `running` to avoid desynchronization if a
        // preceding single-point dip shifted `lastCleanDist` relative to raw distance.
        cumulativeShift = running - entries[win.wEnd].distance!;
        lastCleanDist = running;
      } else {
        // tunnel_catchup: preserve exact rawWindowDelta (zero cumulative shift)
        if (applyRepair && config.smoothTunnelCatchups) {
          const weightSum = win.expectedSteps.reduce(
            (a, b) => a + Math.max(0, b),
            0
          );
          const count = win.wEnd - win.spanStart + 1;
          let running = base;
          for (let k = win.spanStart; k <= win.wEnd; k++) {
            const share =
              weightSum > 0
                ? Math.max(0, win.expectedSteps[k - win.spanStart]) / weightSum
                : 1 / count;
            running += Math.max(0, win.rawWindowDelta) * share;
            if (entries[k].distance !== undefined) {
              repairedDistances[k] = round2(running);
              markModified(k);
            }
          }
          cumulativeShift = running - entries[win.wEnd].distance!;
          lastCleanDist = running;
        } else {
          for (let k = win.spanStart; k <= win.wEnd; k++) {
            if (entries[k].distance !== undefined) {
              const shifted = entries[k].distance! + cumulativeShift;
              repairedDistances[k] = round2(shifted);
              if (cumulativeShift !== 0) markModified(k);
              lastCleanDist = shifted;
            }
          }
        }
      }
      i = win.wEnd;
      continue;
    }

    const back = backwardByIndex.get(i);
    if (back) {
      const prevClean =
        lastCleanDist ?? (entries[back.prevFiniteIndex].distance! + cumulativeShift);
      if (back.isSinglePointDip) {
        const nextShifted =
          entries[back.nextFiniteIndex].distance! + cumulativeShift;
        const interpolated = Math.min(
          nextShifted,
          Math.max(prevClean, prevClean + Math.max(0, back.expectedStep))
        );
        repairedDistances[i] = round2(interpolated);
        markModified(i);
        lastCleanDist = interpolated;
      } else {
        // Persistent baseline drop: clamp delta to 0 and re-anchor shift directly
        cumulativeShift = prevClean - entries[i].distance!;
        repairedDistances[i] = round2(prevClean);
        markModified(i);
        lastCleanDist = prevClean;
      }
      continue;
    }

    if (entries[i].distance !== undefined) {
      let shifted = entries[i].distance! + cumulativeShift;
      if (lastCleanDist !== undefined && shifted < lastCleanDist) {
        shifted = lastCleanDist;
        markModified(i);
      } else if (cumulativeShift !== 0) {
        markModified(i);
      }
      repairedDistances[i] = round2(shifted);
      lastCleanDist = shifted;
    }
  }

  // 6. Build structured anomaly events
  const anomalies: DistanceAnomalyEvent[] = [];
  for (const w of windowAnomalies) {
    const affectedLapSet = new Set<number>();
    for (let k = w.wStart; k <= w.wEnd; k++) {
      affectedLapSet.add(entries[k].lapArrayIndex);
    }
    const lapIndex = entries[w.jumpIndex].lapArrayIndex;
    anomalies.push({
      kind: w.kind,
      activityIndex,
      recordIndex: w.jumpIndex,
      windowStartIndex: w.wStart,
      windowEndIndex: w.wEnd,
      lapIndex,
      affectedLapIndices: [...affectedLapSet].sort((a, b) => a - b),
      timestamp:
        entries[w.jumpIndex].timeMs !== undefined
          ? new Date(entries[w.jumpIndex].timeMs!)
          : undefined,
      dtSeconds: round3(w.dtSeconds),
      rawStepDeltaMeters: round2(w.rawStepDelta),
      impliedSpeedMps: round2(w.impliedSpeed),
      rawWindowDeltaMeters: round2(w.rawWindowDelta),
      expectedWindowDeltaMeters: round2(w.expectedWindowDelta),
      excessMeters: round2(w.excessMeters),
      message:
        w.kind === "tunnel_catchup"
          ? `GPS catch-up at record ${w.jumpIndex} (+${round2(w.rawStepDelta)}m in ${round2(w.dtSeconds)}s) matches preceding stuck window (${round2(w.expectedWindowDelta)}m expected).`
          : `Phantom distance jump at record ${w.jumpIndex} (+${round2(w.rawStepDelta)}m in ${round2(w.dtSeconds)}s, implied ${round2(w.impliedSpeed)} m/s; ~${round2(w.excessMeters)}m excess over window [${w.wStart}..${w.wEnd}]).`,
    });
  }

  for (const b of backwardSteps) {
    const lapIndex = entries[b.index].lapArrayIndex;
    anomalies.push({
      kind: "backward_step",
      activityIndex,
      recordIndex: b.index,
      windowStartIndex: b.index,
      windowEndIndex: b.index,
      lapIndex,
      affectedLapIndices: [lapIndex],
      timestamp:
        entries[b.index].timeMs !== undefined
          ? new Date(entries[b.index].timeMs!)
          : undefined,
      dtSeconds: round3(b.dtSeconds),
      rawStepDeltaMeters: round2(b.rawStepDelta),
      impliedSpeedMps: b.dtSeconds > 0 ? round2(b.rawStepDelta / b.dtSeconds) : 0,
      rawWindowDeltaMeters: round2(b.rawStepDelta),
      expectedWindowDeltaMeters: 0,
      excessMeters: 0,
      message: `Backward distance step at record ${b.index} (${round2(b.rawStepDelta)}m${b.isSinglePointDip ? ", single-point dip" : ", baseline drop"}).`,
    });
  }
  anomalies.sort((a, b) => a.recordIndex - b.recordIndex);

  // 7. Compute session-level and lap-level distance impacts
  const totalJumpExcess = windowAnomalies.reduce(
    (sum, w) => sum + w.excessMeters,
    0
  );
  let firstRepairedDist: number | undefined;
  for (let i = 0; i < repairedDistances.length; i++) {
    if (repairedDistances[i] !== undefined) {
      firstRepairedDist = repairedDistances[i];
      break;
    }
  }
  let lastRepairedDist: number | undefined;
  for (let i = repairedDistances.length - 1; i >= 0; i--) {
    if (repairedDistances[i] !== undefined) {
      lastRepairedDist = repairedDistances[i];
      break;
    }
  }
  const rawSpan =
    firstFiniteDist !== undefined && lastFiniteDist !== undefined
      ? lastFiniteDist - firstFiniteDist
      : 0;
  const repairedSpan =
    firstRepairedDist !== undefined && lastRepairedDist !== undefined
      ? lastRepairedDist - firstRepairedDist
      : 0;
  const netSessionDelta = repairedSpan - rawSpan;

  const estimatedCleanTotalDistanceMeters =
    jumpCount > 0 || backwardStepCount > 0
      ? round2(Math.max(0, originalTotalDistanceMeters + netSessionDelta))
      : originalTotalDistanceMeters;
  const estimatedInflationMeters =
    jumpCount > 0
      ? round2(
          Math.max(
            0,
            originalTotalDistanceMeters - estimatedCleanTotalDistanceMeters
          )
        )
      : round2(totalJumpExcess);

  // Per-lap impacts
  const lapJumpCounts = new Map<number, number>();
  const lapBackwardCounts = new Map<number, number>();
  for (const a of anomalies) {
    if (a.kind === "distance_jump") {
      for (const li of a.affectedLapIndices) {
        lapJumpCounts.set(li, (lapJumpCounts.get(li) ?? 0) + 1);
      }
    } else if (a.kind === "backward_step") {
      lapBackwardCounts.set(
        a.lapIndex,
        (lapBackwardCounts.get(a.lapIndex) ?? 0) + 1
      );
    }
  }

  const lapImpacts: DistanceAnomalyLapImpact[] = [];
  const lapRepairedDistanceMap = new Map<number, number>();

  for (const range of lapRanges) {
    const lapIdx = range.lapArrayIndex;
    const lapJumps = lapJumpCounts.get(lapIdx) ?? 0;
    const lapBacks = lapBackwardCounts.get(lapIdx) ?? 0;
    if (lapJumps === 0 && lapBacks === 0) continue;
    if (range.endIndex < range.startIndex) continue;

    const lap = sourceLaps[lapIdx];

    // Resolve nearest valid finite anchor indices so laps with missing edge distances
    // (such as GPX Lap 0 where records[0].distance === undefined) repair cleanly.
    let anchorStartIdx = -1;
    if (range.startIndex > 0) {
      for (let s = range.startIndex - 1; s >= 0; s--) {
        if (entries[s].distance !== undefined) {
          anchorStartIdx = s;
          break;
        }
      }
    }
    if (anchorStartIdx === -1) {
      for (let s = range.startIndex; s <= range.endIndex; s++) {
        if (entries[s].distance !== undefined) {
          anchorStartIdx = s;
          break;
        }
      }
    }

    let anchorEndIdx = -1;
    for (let s = range.endIndex; s >= range.startIndex; s--) {
      if (entries[s].distance !== undefined) {
        anchorEndIdx = s;
        break;
      }
    }

    const rawAnchorStart =
      anchorStartIdx >= 0 ? entries[anchorStartIdx].distance : undefined;
    const rawAnchorEnd =
      anchorEndIdx >= 0 ? entries[anchorEndIdx].distance : undefined;
    const repAnchorStart =
      anchorStartIdx >= 0 ? repairedDistances[anchorStartIdx] : undefined;
    const repAnchorEnd =
      anchorEndIdx >= 0 ? repairedDistances[anchorEndIdx] : undefined;

    const rawLapSpan =
      rawAnchorStart !== undefined &&
      rawAnchorEnd !== undefined &&
      anchorEndIdx > anchorStartIdx
        ? rawAnchorEnd - rawAnchorStart
        : 0;
    const repLapSpan =
      repAnchorStart !== undefined &&
      repAnchorEnd !== undefined &&
      anchorEndIdx > anchorStartIdx
        ? repAnchorEnd - repAnchorStart
        : rawLapSpan;

    const originalLapDist = round2(
      typeof lap.totalDistance === "number" && Number.isFinite(lap.totalDistance)
        ? lap.totalDistance
        : Math.max(0, rawLapSpan)
    );
    const lapDeltaChange = repLapSpan - rawLapSpan;
    const shouldAdjustLapSummary =
      lapJumps > 0 || (lapBacks > 0 && Math.abs(lapDeltaChange) >= 0.01);

    const cleanLapDist = shouldAdjustLapSummary
      ? round2(Math.max(0, originalLapDist + lapDeltaChange))
      : originalLapDist;
    const lapInflation = round2(Math.max(0, originalLapDist - cleanLapDist));

    if (shouldAdjustLapSummary) {
      lapRepairedDistanceMap.set(lapIdx, cleanLapDist);
    }

    lapImpacts.push({
      activityIndex,
      lapIndex: lapIdx,
      originalDistanceMeters: originalLapDist,
      estimatedCleanDistanceMeters: cleanLapDist,
      estimatedInflationMeters: lapInflation,
      ...(applyRepair && shouldAdjustLapSummary
        ? { repairedDistanceMeters: cleanLapDist }
        : {}),
      jumpCount: lapJumps,
      backwardStepCount: lapBacks,
    });
  }

  // 8. If repair mode is OFF or nothing needs changing, return untouched activity
  const hasAnyRepairAction =
    applyRepair &&
    (modifiedRecordCount > 0 || lapRepairedDistanceMap.size > 0);

  if (!hasAnyRepairAction) {
    return {
      sportCategory,
      maxPlausibleSpeedMps,
      speedCalibrationFactor,
      originalTotalDistanceMeters,
      estimatedCleanTotalDistanceMeters,
      estimatedInflationMeters,
      jumpCount,
      tunnelCatchupCount,
      backwardStepCount,
      anomalies,
      lapImpacts,
      repairedActivity: activity,
      repaired: false,
    };
  }

  // Clone only modified laps and modified records (strictly non-mutating)
  const nextLaps: ActivityLapType[] = sourceLaps.map((lap, lapIdx) => {
    const range = lapRanges[lapIdx];
    let lapRecordModified = false;
    if (range.endIndex >= range.startIndex) {
      for (let s = range.startIndex; s <= range.endIndex; s++) {
        if (modifiedFlags[s] === 1) {
          lapRecordModified = true;
          break;
        }
      }
    }
    const nextLapDistance = lapRepairedDistanceMap.get(lapIdx);
    const lapDistanceFieldModified =
      nextLapDistance !== undefined && lap.totalDistance !== undefined;

    let avgSpeedPatch: Partial<ActivityLapType> = {};
    if (
      nextLapDistance !== undefined &&
      typeof lap.totalTimerTime === "number" &&
      Number.isFinite(lap.totalTimerTime) &&
      lap.totalTimerTime > 0
    ) {
      const nextAvgSpeed = round3(nextLapDistance / lap.totalTimerTime);
      avgSpeedPatch = {
        ...(lap.avgSpeed !== undefined ? { avgSpeed: nextAvgSpeed } : {}),
        ...(lap.enhancedAvgSpeed !== undefined
          ? { enhancedAvgSpeed: nextAvgSpeed }
          : {}),
      };
    }
    const lapSpeedModified = Object.keys(avgSpeedPatch).length > 0;

    if (!lapRecordModified && !lapDistanceFieldModified && !lapSpeedModified) {
      return lap;
    }

    const nextRecords = lapRecordModified
      ? (lap.records ?? []).map((rec, recIdx) => {
          const s = range.startIndex + recIdx;
          if (modifiedFlags[s] === 0) return rec;
          return {
            ...rec,
            distance: repairedDistances[s],
          };
        })
      : lap.records;

    return {
      ...lap,
      records: nextRecords,
      ...(lapDistanceFieldModified ? { totalDistance: nextLapDistance } : {}),
      ...avgSpeedPatch,
    };
  });

  const sessionDistanceChanged =
    (jumpCount > 0 || backwardStepCount > 0) &&
    estimatedCleanTotalDistanceMeters !== originalTotalDistanceMeters;
  const repairedTotalDistanceMeters = sessionDistanceChanged
    ? estimatedCleanTotalDistanceMeters
    : originalTotalDistanceMeters;

  let sessionAvgSpeedPatch: Partial<ActivityType> = {};
  if (
    sessionDistanceChanged &&
    typeof activity.totalTimerTime === "number" &&
    Number.isFinite(activity.totalTimerTime) &&
    activity.totalTimerTime > 0
  ) {
    const nextSessionAvgSpeed = round3(
      repairedTotalDistanceMeters / activity.totalTimerTime
    );
    sessionAvgSpeedPatch = {
      ...(activity.avgSpeed !== undefined
        ? { avgSpeed: nextSessionAvgSpeed }
        : {}),
      ...(activity.enhancedAvgSpeed !== undefined
        ? { enhancedAvgSpeed: nextSessionAvgSpeed }
        : {}),
    };
  }

  const repairedActivity: ActivityType = {
    ...activity,
    laps: nextLaps,
    ...(sessionDistanceChanged && activity.totalDistance !== undefined
      ? { totalDistance: repairedTotalDistanceMeters }
      : {}),
    ...sessionAvgSpeedPatch,
  };

  return {
    sportCategory,
    maxPlausibleSpeedMps,
    speedCalibrationFactor,
    originalTotalDistanceMeters,
    estimatedCleanTotalDistanceMeters,
    estimatedInflationMeters,
    repairedTotalDistanceMeters,
    jumpCount,
    tunnelCatchupCount,
    backwardStepCount,
    anomalies,
    lapImpacts,
    repairedActivity,
    repaired: true,
  };
}

function emptyDiagnostics(
  enabled: boolean,
  config: ResolvedDetectionConfig
): DistanceAnomalyDiagnostics {
  return {
    enabled,
    detected: false,
    repaired: false,
    sportCategory: "other",
    maxPlausibleSpeedMps:
      config.maxPlausibleSpeedOverride ?? SPORT_MAX_PLAUSIBLE_SPEED_MPS.other,
    speedCalibrationFactor: 1.0,
    originalTotalDistanceMeters: 0,
    estimatedCleanTotalDistanceMeters: 0,
    estimatedInflationMeters: 0,
    jumpCount: 0,
    tunnelCatchupCount: 0,
    backwardStepCount: 0,
    anomalies: [],
    lapImpacts: [],
  };
}

function runOnFileType(
  file: FileType,
  options:
    | boolean
    | DistanceAnomalyDetectionOptions
    | DistanceAnomalyRepairOptions
    | undefined,
  applyRepair: boolean
): DistanceAnomalyRepairFileResult {
  const config = resolveDetectionConfig(options);
  if (!config.enabled) {
    return { activity: file, diagnostics: emptyDiagnostics(false, config) };
  }

  const activities = file.activities ?? [];
  if (activities.length === 0) {
    return { activity: file, diagnostics: emptyDiagnostics(true, config) };
  }

  const analyses = activities.map((activity, idx) =>
    analyzeSingleActivity(activity, idx, config, applyRepair)
  );

  const primary =
    analyses.find(
      (a) => a.jumpCount > 0 || a.backwardStepCount > 0 || a.tunnelCatchupCount > 0
    ) ?? analyses[0];

  const originalTotalDistanceMeters = round2(
    analyses.reduce((s, a) => s + a.originalTotalDistanceMeters, 0)
  );
  const estimatedCleanTotalDistanceMeters = round2(
    analyses.reduce((s, a) => s + a.estimatedCleanTotalDistanceMeters, 0)
  );
  const estimatedInflationMeters = round2(
    analyses.reduce((s, a) => s + a.estimatedInflationMeters, 0)
  );
  const jumpCount = analyses.reduce((s, a) => s + a.jumpCount, 0);
  const tunnelCatchupCount = analyses.reduce(
    (s, a) => s + a.tunnelCatchupCount,
    0
  );
  const backwardStepCount = analyses.reduce(
    (s, a) => s + a.backwardStepCount,
    0
  );
  const anyRepaired = analyses.some((a) => a.repaired);
  const anomalies = analyses.flatMap((a) => a.anomalies);
  const lapImpacts = analyses.flatMap((a) => a.lapImpacts);

  const diagnostics: DistanceAnomalyDiagnostics = {
    enabled: true,
    detected: jumpCount > 0 || backwardStepCount > 0,
    repaired: anyRepaired,
    sportCategory: primary.sportCategory,
    maxPlausibleSpeedMps: primary.maxPlausibleSpeedMps,
    speedCalibrationFactor: primary.speedCalibrationFactor,
    originalTotalDistanceMeters,
    estimatedCleanTotalDistanceMeters,
    estimatedInflationMeters,
    ...(anyRepaired
      ? {
          repairedTotalDistanceMeters: round2(
            analyses.reduce(
              (s, a) =>
                s +
                (a.repairedTotalDistanceMeters ?? a.originalTotalDistanceMeters),
              0
            )
          ),
        }
      : {}),
    jumpCount,
    tunnelCatchupCount,
    backwardStepCount,
    anomalies,
    lapImpacts,
  };

  if (!anyRepaired) {
    return { activity: file, diagnostics };
  }

  return {
    activity: {
      ...file,
      activities: analyses.map((a) => a.repairedActivity),
    },
    diagnostics,
  };
}

/**
 * Pure, non-mutating read-only detector for phantom distance jumps, GPS tunnel
 * catch-ups, and backward distance steps across a `TrackDocument` or `FileType`.
 */
export function detectActivityDistanceAnomalies(
  input: TrackDocument | FileType,
  options?: boolean | DistanceAnomalyDetectionOptions
): DistanceAnomalyDiagnostics {
  const file = isTrackDocument(input) ? input.facets.activity : input;
  if (!file) {
    return emptyDiagnostics(
      resolveDetectionConfig(options).enabled,
      resolveDetectionConfig(options)
    );
  }
  return runOnFileType(file, options, false).diagnostics;
}

/**
 * Pure, non-mutating opt-in repair for distance anomalies across a
 * `TrackDocument` or `FileType`. Deep-clones only modified records/laps/sessions
 * and never mutates frozen input objects.
 */
export function repairActivityDistanceAnomalies<T extends TrackDocument>(
  input: T,
  options?: boolean | DistanceAnomalyRepairOptions
): T;
export function repairActivityDistanceAnomalies(
  input: FileType,
  options?: boolean | DistanceAnomalyRepairOptions
): DistanceAnomalyRepairFileResult;
export function repairActivityDistanceAnomalies(
  input: TrackDocument | FileType,
  options?: boolean | DistanceAnomalyRepairOptions
): TrackDocument | DistanceAnomalyRepairFileResult {
  if (isTrackDocument(input)) {
    const file = input.facets.activity;
    if (!file) {
      const diagnostics = emptyDiagnostics(
        resolveDetectionConfig(options).enabled,
        resolveDetectionConfig(options)
      );
      return {
        ...input,
        diagnostics: {
          ...input.diagnostics,
          distanceAnomalies: diagnostics,
        },
      };
    }
    const { activity, diagnostics } = runOnFileType(file, options, true);
    return {
      ...input,
      facets:
        activity === file
          ? input.facets
          : {
              ...input.facets,
              activity,
            },
      diagnostics: {
        ...input.diagnostics,
        distanceAnomalies: diagnostics,
      },
    };
  }

  return runOnFileType(input, options, true);
}

export function formatDistanceAnomalyWarning(
  diagnostics: DistanceAnomalyDiagnostics
): string | undefined {
  if (!diagnostics.detected && !diagnostics.repaired) return undefined;
  const parts: string[] = [];
  if (diagnostics.jumpCount > 0) {
    parts.push(
      `${diagnostics.jumpCount} distance jump(s) (~${diagnostics.estimatedInflationMeters}m inflation)`
    );
  }
  if (diagnostics.backwardStepCount > 0) {
    parts.push(`${diagnostics.backwardStepCount} backward distance step(s)`);
  }
  if (parts.length === 0) return undefined;
  const action = diagnostics.repaired ? "repaired" : "detected";
  return `Distance anomaly diagnostics ${action} ${parts.join(" and ")}.`;
}
