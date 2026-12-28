import type {
  DistanceAnomalyDetectionOptions,
  DistanceAnomalyDiagnostics,
  DistanceAnomalyRepairOptions,
} from "./activity/distance-anomalies.js";
import type {
  TimestampSanitizationOptions,
  TimestampSanitizationReport,
} from "./activity/timestamp-sanitization.js";
import type { FITDiagnosticsV1, FITDocumentParseOptions, HealthDocumentV1 } from "./FIT/health.js";
import type { FileType } from "./types.js";

export type BuiltInTrackFormat = "fit" | "gpx" | "tcx";
export type TrackFormat = BuiltInTrackFormat | (string & {});

export type TrackDocumentKind =
  | "activity"
  | "health"
  | "course"
  | "route"
  | "waypoint"
  | "workout"
  | "device"
  | "unknown"
  | (string & {});

export type TrackInput = Buffer | Uint8Array | string;

export interface DecodeOptions {
  format?: TrackFormat;
  includeNative?: boolean;
  fit?: FITDocumentParseOptions;
  /**
   * Automatically sanitize corrupt hardware timestamps (cold-start RTC jumps,
   * FIT epoch-0 / future sentinels, mid-stream backward steps) and repair
   * contaminated session/lap summaries.
   *
   * Pass `false` to disable sanitization and return raw decoded timestamps,
   * or pass an options object to customize thresholds / `referenceNow`.
   * Defaults to `true`.
   */
  sanitizeTimestamps?: boolean | TimestampSanitizationOptions;
  /**
   * Run read-only distance-jump / GPS-teleport anomaly diagnostics on decoded
   * activities without mutating records or summaries.
   * Defaults to `true`.
   */
  detectDistanceAnomalies?: boolean | DistanceAnomalyDetectionOptions;
  /**
   * Opt-in repair for phantom distance jumps, backward distance steps, and
   * optional tunnel catch-up smoothing. Recomputes affected lap/session
   * distances and average speeds.
   * Defaults to `false`.
   */
  repairDistanceAnomalies?: boolean | DistanceAnomalyRepairOptions;
}

export interface EncodeOptions {
  format: TrackFormat;
}

export interface TranscodeOptions extends EncodeOptions {
  sourceFormat?: TrackFormat;
  /**
   * Controls automatic timestamp sanitization during source decoding.
   * Defaults to `true`.
   */
  sanitizeTimestamps?: boolean | TimestampSanitizationOptions;
  /**
   * Opt-in repair for distance anomalies during source decoding.
   * Defaults to `false`.
   */
  repairDistanceAnomalies?: boolean | DistanceAnomalyRepairOptions;
}

export interface CourseEncodeOptions {
  sourceFormat?: TrackFormat;
}

export interface TrackSourceMetadata {
  byteLength: number;
}

export interface TrackDocumentMetadata {
  title?: string;
  creator?: string;
  createdAt?: Date;
  fileType?: string | number;
  manufacturer?: string | number;
  product?: string | number;
  productName?: string;
  serialNumber?: string;
  softwareVersion?: number;
}

export interface TrackDocumentDiagnostics {
  durationMs: number;
  warnings: string[];
  fit?: FITDiagnosticsV1;
  timestampSanitization?: TimestampSanitizationReport;
  distanceAnomalies?: DistanceAnomalyDiagnostics;
}

export interface TrackDocumentFacets {
  activity?: FileType;
  health?: HealthDocumentV1;
}

export interface TrackDocument<TNative = unknown> {
  schemaVersion: "2";
  format: TrackFormat;
  kinds: TrackDocumentKind[];
  source: TrackSourceMetadata;
  metadata: TrackDocumentMetadata;
  facets: TrackDocumentFacets;
  native?: TNative;
  diagnostics: TrackDocumentDiagnostics;
}

export interface TrackSwapOptions {
  adapters?: readonly import("./core/format-adapter.js").TrackFormatAdapter[];
  includeBuiltInAdapters?: boolean;
}
