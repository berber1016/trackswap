export { TrackSwap } from "./TrackSwap.js";
export { TrackSwap as default } from "./TrackSwap.js";

export type {
  CourseEncodeOptions,
  BuiltInTrackFormat,
  DecodeOptions,
  EncodeOptions,
  TrackDocument,
  TrackDocumentDiagnostics,
  TrackDocumentFacets,
  TrackDocumentKind,
  TrackDocumentMetadata,
  TrackFormat,
  TrackInput,
  TrackSourceMetadata,
  TrackSwapOptions,
  TranscodeOptions,
} from "./document.js";
export {
  TrackSwapError,
  type TrackSwapErrorCode,
} from "./errors.js";
export type {
  AdapterDecodeResult,
  FITCourseAdapter,
  TrackFormatAdapter,
} from "./core/format-adapter.js";

export type {
  ActivityDeviceSensor,
  ActivityDeviceSummary,
  ActivityLapType,
  ActivityLinkType,
  ActivityLengthType,
  ActivityRecordType,
  ActivityRecoveryHeartRate,
  ActivityStrengthExerciseType,
  ActivityStrengthSetType,
  ActivityTemperatureSummary,
  ActivityTrainingEffect,
  ActivityType,
  FileType,
  HeartRateSourceKind,
  UserProfileType,
  WorkoutFeelLevel,
} from "./types.js";
export type { DeviceInfoMesgType, EventMesgType } from "./FIT/types.js";
export {
  FIT_SEMICIRCLE_INVALID_SINT32,
  normalizeFitSemicircleToDegrees,
  semicirclesToDegrees,
} from "./util.js";

export {
  classifySportCategory,
  detectActivityDistanceAnomalies,
  repairActivityDistanceAnomalies,
  SPORT_MAX_PLAUSIBLE_SPEED_MPS,
} from "./activity/distance-anomalies.js";
export type {
  DistanceAnomalyDetectionOptions,
  DistanceAnomalyDiagnostics,
  DistanceAnomalyEvent,
  DistanceAnomalyKind,
  DistanceAnomalyLapImpact,
  DistanceAnomalyRepairFileResult,
  DistanceAnomalyRepairOptions,
  DistanceAnomalySportCategory,
} from "./activity/distance-anomalies.js";

export {
  DEFAULT_DOMINANT_SEGMENT_MIN_RATIO,
  DEFAULT_MAX_FUTURE_SKEW_MS,
  DEFAULT_MAX_STRIPPED_OUTLIER_RATIO,
  DEFAULT_MIN_VALID_TIMESTAMP_MS,
  DEFAULT_SEGMENT_GAP_THRESHOLD_MS,
  FIT_TIMESTAMP_INVALID_UINT32,
  sanitizeActivityTimestamps,
} from "./activity/timestamp-sanitization.js";
export type {
  TimestampRepairKind,
  TimestampSanitizationOptions,
  TimestampSanitizationRepair,
  TimestampSanitizationReport,
  TimestampSanitizationResult,
} from "./activity/timestamp-sanitization.js";

export {
  buildHealthDocumentFromMessages,
  detectFITKinds,
  TRACKSWAP_HEALTH_PARSER_VERSION,
} from "./FIT/health.js";
export type {
  FITDiagnosticWarningV1,
  FITDiagnosticsV1,
  FITDocumentParseOptions,
  FITHealthBuildEnvironment,
  FITMessages,
  FITPrimaryKind,
  HealthDocumentV1,
  HealthIntervalV1,
  HealthMessagePointerV1,
  HealthMetricCode,
  HealthPointV1,
  HealthSessionSegmentV1,
  HealthSessionV1,
  HealthSummaryV1,
  HealthValueStatus,
} from "./FIT/health.js";
