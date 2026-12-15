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
