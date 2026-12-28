import type { TimestampSanitizationReport } from "./activity/timestamp-sanitization.js";
import {
  LapMesgType,
  LengthMesgType,
  RecordMesgType,
  SetMesgType,
  SessionMesgType,
} from "./FIT/types.js";
import { IntensityType } from "./TCX/types.js";

export interface Token {
  type: "open" | "close" | "text";
  tag: string;
  attributes?: AttributeType;
  value?: string | number;
}

export interface TokenAST {
  tag: string;
  attributes?: AttributeType;
  children?: TokenAST[];
  value?: string | number;
}

export interface AttributeType {
  [key: string]: string;
}

/**
 * The latitude of the point. Decimal degrees, WGS84 datum.
 * @type {number} -90.0 <= value <= 90.0
 */
export type LatitudeType = number;
/**
 * The longitude of the point. Decimal degrees, WGS84 datum.
 * @type {number} -180.0 <= value < 180.0
 */
export type LongitudeType = number;

/**
 * Used for bearing, heading, course. Units are decimal degrees, true (not magnetic).
 * @type {number} 0.0 <= value < 360.0

 */
export type DegreesType = number;

export interface ExtensionsType {
  [key: string]: string | number | undefined | ExtensionsType;
}

/**
 * Parse File Type
 */
export interface FileType {
  // ========== file origin message ==========
  metadata?: {
    originType: "GPX" | "FIT" | "TCX" | "HIJSON";
    fileName?: string;
    fileType?: string;
    timestampSanitization?: TimestampSanitizationReport;
  };
  /**
   * 描述 gpx points
   */
  points?: ActivityRecordType[];
  /**
   * 描述 gpx routes、 tcx course
   */
  routes?: ActivityLapType[];

  activities?: ActivityType[];
  userProfile?: UserProfileType;
}

export interface UserProfileType {
  // ========== user attribute ==========
  name?: string;
  weight?: number;
  gender?: string;
  age?: number;
  height?: number;
  language?: string;
  defaultMaxBikingHeartRate?: number;
  defaultMaxHeartRate?: number;
  // ========== setting ==========
  hrSetting?: string;
  speedSetting?: string;
  distSetting?: string;
  powerSetting?: string;
  activityClass?: number;
  positionSetting?: string;
  temperatureSetting?: string;
  elevSetting?: string;
  weightSetting?: string;
}

export type WorkoutFeelLevel =
  | "very_weak"
  | "weak"
  | "normal"
  | "strong"
  | "very_strong";

export type HeartRateSourceKind = "chest_strap" | "optical" | "unknown";

export interface ActivityDeviceSensor {
  deviceType: string;
  manufacturer?: string;
  product?: string | number;
  productName?: string;
  antTransmissionType?: number;
}

export interface ActivityDeviceSummary {
  /** Primary recording device manufacturer (e.g. garmin). */
  manufacturer?: string;
  /** Primary recording device product identifier or name. */
  product?: string | number;
  /** Human-readable product name when present in device info. */
  productName?: string;
  /** Firmware/software version string. */
  softwareVersion?: string;
  /** Primary recording device serial number string. */
  serialNumber?: string;
  /** Identified external sensors attached during the activity. */
  sensors: ActivityDeviceSensor[];
  /** Inferred heart rate source kind (external chest strap vs optical vs unknown). */
  heartRateSource: HeartRateSourceKind;
  hasPowerMeter: boolean;
  hasFootPod: boolean;
}

export interface ActivityRecoveryHeartRate {
  /** Post-exercise recovery heart rate in bpm from FIT recovery_hr event. */
  bpm: number;
  /** Event collection timestamp (UTC Date). */
  timestamp?: Date;
  /** Heart rate drop from session end heart rate to recovery heart rate (bpm). */
  dropBpm?: number;
}

export interface ActivityTemperatureSummary {
  avg?: number;
  max?: number;
  min?: number;
}

export interface ActivityTrainingEffect {
  aerobic?: number;
  anaerobic?: number;
}

/**
 * Activity Type 直接继承自 FIT 的 session message，
 *
 * gpx -> trk
 * fit -> session
 * tcx -> Activity
 * 对应 gpx 的 trk ， fit 的 sessions, tcx 的 Activity
 */
export interface ActivityType extends Partial<SessionMesgType> {
  /**
   * 活动索引
   */
  index: number;
  /**
   * 结束时间
   */
  endTime?: Date;
  laps?: ActivityLapType[];
  /** Ordered strength-training active/rest phases for this activity. */
  strengthSets?: ActivityStrengthSetType[];
  /** Normalized 1-10 integer RPE derived from FIT workoutRpe. */
  normalizedRpe?: number;
  /** Normalized subjective workout feel derived from FIT workoutFeel. */
  normalizedFeel?: WorkoutFeelLevel;
  /** Primary recording device and attached external sensors summary. */
  deviceSummary?: ActivityDeviceSummary;
  /** Post-exercise recovery heart rate extracted from FIT event messages. */
  recoveryHeartRate?: ActivityRecoveryHeartRate;
  /** Validated ambient temperature summary in degrees Celsius. */
  temperatureSummary?: ActivityTemperatureSummary;
  /** Validated aerobic/anaerobic training effect summary (0.0-5.0). */
  trainingEffect?: ActivityTrainingEffect;
  /** GPX trk/name or an equivalent source activity title. */
  activityName?: string;
  /** GPX trk/cmt. */
  comment?: string;
  /** GPX trk/desc. */
  description?: string;
  /** GPX trk/src. */
  source?: string;
  /** GPX trk/link values. */
  links?: ActivityLinkType[];
  /** GPX trk/number. */
  activityNumber?: number;
  /** Original GPX trk/extensions payload. */
  gpxExtensions?: ExtensionsType;
}

export interface ActivityStrengthExerciseType {
  /** FIT exercise category, for example `deadlift` or `cardio`. */
  category: string | number;
  /** Raw category-specific FIT exercise-name enum value. */
  categorySubtype?: number;
  /** Stable Garmin FIT profile name, for example `straightLegDeadlift`. */
  name?: string;
}

export interface ActivityStrengthSetType extends SetMesgType {
  /** Stable zero-based order inside the activity. */
  index: number;
  /** Category/subtype pairs projected into portable exercise labels. */
  exercises: ActivityStrengthExerciseType[];
}

export interface ActivityLinkType {
  href?: string;
  text?: string;
  type?: string;
}

/**
 * Activity Record Type 直接继承自 FIT 的 record message，
 * 将 其他文件类型的数据向 FIT 结构对齐
 */
export interface ActivityRecordType extends RecordMesgType {
  /**
   *  lap 索引
   */
  lapIndex: number;
  /**
   * 记录索引
   */
  index: number;
  // ================== GPX Additional Properties ===============
  /**
   * Horizontal dilution of precision.
   */
  hdop?: number;
  /**
   * Vertical dilution of precision.
   */
  vdop?: number;
  /**
   * Position dilution of precision.
   */
  pdop?: number;
  course?: number;
  magvar?: number;
  geoidheight?: number;
  pointName?: string;
  comment?: string;
  source?: string;
  links?: ActivityLinkType[];
  symbol?: string;
  pointType?: string;
  fix?: string;
  sat?: number;
  ageofdgpsdata?: number;
  dgpsid?: number;
  gpxExtensions?: ExtensionsType;
  /**
   * 转弯角度
   */
  turn?: number;

  /**
   * 记录描述
   */
  description?: string;
}

export interface ActivityLengthType extends LengthMesgType {
  // 记录索引
  index: number;
}
/**
 * Segments & fit(lap) & tcx(lap)
 */
export interface ActivityLapType extends LapMesgType {
  /**
   * 活动索引
   */
  index: number;
  /**
   * 结束时间
   */
  endTime?: Date;
  /** TCX Course / GPX rte 等路线的展示名称（可选） */
  routeName?: string;
  /** GPX rte/cmt. */
  comment?: string;
  /** GPX rte/desc. */
  description?: string;
  /** GPX rte/src. */
  source?: string;
  /** GPX rte/link values. */
  links?: ActivityLinkType[];
  /** GPX rte/number. */
  routeNumber?: number;
  /** GPX rte/type. */
  routeType?: string;
  /** Original GPX rte or trkseg extensions payload. */
  gpxExtensions?: ExtensionsType;
  records: ActivityRecordType[];
  lengths: ActivityLengthType[];
}
