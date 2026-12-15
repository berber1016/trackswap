import { BaseActivityConverter, ActivityContext } from "./base.js";
import {
  ActivityDeviceSensor,
  ActivityDeviceSummary,
  ActivityLapType,
  ActivityLengthType,
  ActivityRecordType,
  ActivityRecoveryHeartRate,
  ActivityTemperatureSummary,
  ActivityTrainingEffect,
  ActivityType,
  FileType,
  HeartRateSourceKind,
  TokenAST,
  WorkoutFeelLevel,
} from "../types.js";
import {
  GPX11Type,
  RteType,
  TrksegType,
  TrkType,
  WptType,
} from "../GPX/types.js";
import {
  DeviceInfoMesgType,
  EventMesgType,
  FITFileType,
  RecordMesgType,
  LapMesgType,
  SessionMesgType,
} from "../FIT/types.js";
import {
  ActivityType as TCXActivityType,
  ActivityLapType as TCXActivityLapType,
  TCXFileType,
  TrackpointType,
  CourseType,
  CoursePointType,
  TrackType,
} from "../TCX/types.js";
import {
  normalizeFitSemicircleToDegrees,
  convertGPXExtensionsMapping,
} from "../util.js";
import dayjs from "dayjs";
import { Profile } from "@garmin/fitsdk";
import type { Dayjs } from "dayjs";
import { MetricsAggregator } from "./metrics/MetricsCalculator.js";

/**
 * Simple mathematical rounding function
 */
function round(value: number, precision: number = 0): number {
  const factor = Math.pow(10, precision);
  return Math.round(value * factor) / factor;
}

// ============ GPX Converter ============

/**
 * GPX to Activity converter
 */
export class GPXToActivityConverter extends BaseActivityConverter {
  name = "gpx-to-activity-converter";
  supportedTags = ["gpx"];

  convert(ast: TokenAST, context: ActivityContext): FileType | undefined {
    if (context.sourceFormat !== "gpx") return undefined;

    const gpx = context.sourceData as GPX11Type;
    return this.convertGPX(gpx);
  }

  private convertGPX(gpx: GPX11Type): FileType {
    const obj: FileType = {
      metadata: {
        originType: "GPX",
        fileType: "gpx",
      },
      activities: [],
    };

    if (gpx.wpt) {
      obj.points = this.convertWpts2Points(gpx.wpt);
    }

    // Convert tracks
    if (gpx.trk) {
      obj.activities = gpx.trk.map((trk, index) =>
        this.convertTrk2Activity(trk, index)
      );
    }

    // Convert routes
    if (gpx.rte) {
      obj.routes = gpx.rte.map((route, index) =>
        this.convertRoute2Lap(route, index)
      );
    }
    return obj;
  }

  /**
   * 将 Wpt 转为 ActivityRecordType
   * @param point
   * @param idx
   * @returns
   */
  protected convertPoint(
    point: WptType,
    idx?: number,
    lapIdx?: number
  ): ActivityRecordType {
    const { extensions } = point;
    const gpxExtensions = extensions
      ? this.convertGPXExtensions(extensions)
      : {};
    return {
      lapIndex: lapIdx || 0,
      index: idx || 0,
      positionLat: point?.lat,
      positionLong: point?.lon,
      altitude: point?.ele,
      heartRate: point?.heartRate,
      speed: point?.speed,
      power: point?.power,
      cadence: point?.cadence,
      course: point?.course,
      magvar: point?.magvar,
      geoidheight: point?.geoidheight,
      pointName: point?.name,
      comment: point?.cmt,
      description: point?.desc,
      source: point?.src,
      links: point?.link,
      symbol: point?.sym,
      pointType: point?.type,
      fix: point?.fix,
      sat: point?.sat,
      hdop: point?.hdop,
      vdop: point?.vdop,
      pdop: point?.pdop,
      ageofdgpsdata: point?.ageofdgpsdata,
      dgpsid: point?.dgpsid,
      gpxExtensions: point?.extensions,
      timestamp: point.time ? dayjs(point.time).toDate() : undefined,
      ...gpxExtensions,
    };
  }
  /**
   * 将 trk 转为 Activity
   * @param trk
   * @param idx
   * @returns
   */
  private convertTrk2Activity(trk: TrkType, idx: number): ActivityType {
    const laps =
      trk.trkseg?.map((trkseg, segIdx) =>
        this.convertTrackSeg2Lap(trkseg, segIdx)
      ) || [];
    // 聚合数据
    const aggregatedData = new MetricsAggregator().calculateLapAggMetrics(
      laps
    ) as SessionMesgType;

    return {
      index: idx,
      messageIndex: idx,
      activityName: trk.name,
      comment: trk.cmt,
      description: trk.desc,
      source: trk.src,
      links: trk.link,
      activityNumber: trk.number,
      sport: trk.type,
      gpxExtensions: trk.extensions,
      laps: laps,
      ...aggregatedData,
    };
  }
  /**
   * 将 trkseg 转为 lap
   * @param seg
   * @param idx
   * @returns
   */
  private convertTrackSeg2Lap(seg: TrksegType, idx: number): ActivityLapType {
    return {
      ...this.convertPoints2Lap(seg.trkpt ?? [], idx),
      gpxExtensions: seg.extensions,
    };
  }

  private convertRoute2Lap(route: RteType, idx: number): ActivityLapType {
    return {
      ...this.convertPoints2Lap(route.rtept ?? [], idx, route.name),
      comment: route.cmt,
      description: route.desc,
      source: route.src,
      links: route.link,
      routeNumber: route.number,
      routeType: route.type,
      gpxExtensions: route.extensions,
    };
  }

  private convertPoints2Lap(
    sourcePoints: WptType[],
    idx: number,
    routeName?: string
  ): ActivityLapType {
    const points = sourcePoints.map((point, pointIndex) =>
      this.convertPoint(point, pointIndex, idx)
    );

    const metricsAggregator = new MetricsAggregator();
    const aggregatedData = metricsAggregator.calculateRecordsAggMetrics(points);
    const processedByIndex = new Map(
      (aggregatedData?.records ?? []).map((record) => [record.index, record])
    );
    const records = points.map(
      (point) => processedByIndex.get(point.index) ?? point
    );

    return {
      index: idx,
      messageIndex: idx,
      routeName,
      ...aggregatedData,
      records,
      lengths: [],
    };
  }
  /**
   * 将 GPX 的 wpt[] 转为 ActivityRecordType 数组
   * @param wpts
   * @returns
   */
  private convertWpts2Points(wpts: WptType[]): ActivityRecordType[] {
    const points: ActivityRecordType[] = [];
    for (let i = 0; i < wpts.length; i++) {
      const point = this.convertPoint(wpts[i], i);
      if (point) points.push(point);
    }
    return points;
  }

  private convertGPXExtensions = (extensions: any): Record<string, any> => {
    let res: Record<string, any> = {};
    Object.entries(extensions).forEach(([key, value]) => {
      if (typeof value !== "undefined" && value !== "undefined") {
        const resultKey =
          (convertGPXExtensionsMapping as Record<string, string>)[key] || key;
        res[resultKey] = this.autoNumber(value);
      }
    });
    return res;
  };

  private autoNumber(val: any) {
    if (typeof val === "string" && val.trim() !== "" && !isNaN(val as any)) {
      return Number(val);
    }
    return val;
  }
}

// ============ FIT Converter ============

const WORKOUT_FEEL_ANCHORS: ReadonlyArray<readonly [number, WorkoutFeelLevel]> =
  [
    [0, "very_weak"],
    [25, "weak"],
    [50, "normal"],
    [75, "strong"],
    [100, "very_strong"],
  ];

const WORKOUT_FEEL_TOLERANCE = 5;
const RECOVERY_HR_MIN_BPM = 30;
const RECOVERY_HR_MAX_BPM = 220;
const RECOVERY_HR_END_LOOKBACK_MS = 60_000;
const FIT_TEMPERATURE_MIN_C = -60;
const FIT_TEMPERATURE_MAX_C = 80;
const FIT_UINT8_INVALID = 255;
const FIT_UINT16_INVALID = 65535;
const FIT_UINT32_INVALID = 4294967295;

const ANTPLUS_DEVICE_TYPE_MAP: Readonly<Record<number, string>> = {
  11: "bike_power",
  15: "multi_sport_speed_distance",
  17: "fitness_equipment",
  25: "env_sensor",
  31: "muscle_oxygen",
  34: "shifting",
  35: "bike_light_main",
  36: "bike_light_shared",
  40: "bike_radar",
  119: "weight_scale",
  120: "heart_rate",
  121: "bike_speed_cadence",
  122: "bike_cadence",
  123: "bike_speed",
  124: "stride_speed_distance",
};

const BLE_DEVICE_TYPE_MAP: Readonly<Record<number, string>> = {
  0: "connected_gps",
  1: "heart_rate",
  2: "bike_power",
  3: "bike_speed_cadence",
  4: "bike_speed",
  5: "bike_cadence",
  6: "footpod",
  7: "bike_trainer",
};

function toSnakeCase(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .toLowerCase();
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeManufacturer(value: unknown): string | undefined {
  if (typeof value === "string") return normalizeOptionalString(value);
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value !== FIT_UINT16_INVALID
  ) {
    return String(value);
  }
  return undefined;
}

function normalizeProduct(
  mesg: DeviceInfoMesgType
): string | number | undefined {
  const named =
    normalizeOptionalString(mesg.garminProduct) ??
    normalizeOptionalString(mesg.faveroProduct);
  if (named !== undefined) return named;

  if (typeof mesg.product === "string") {
    return normalizeOptionalString(mesg.product);
  }
  if (
    typeof mesg.product === "number" &&
    Number.isFinite(mesg.product) &&
    mesg.product !== FIT_UINT16_INVALID
  ) {
    return mesg.product;
  }
  return undefined;
}

function normalizeSoftwareVersion(value: unknown): string | undefined {
  if (typeof value === "string") return normalizeOptionalString(value);
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value !== FIT_UINT16_INVALID &&
    value !== 655.35
  ) {
    return String(value);
  }
  return undefined;
}

function normalizeSerialNumber(value: unknown): string | undefined {
  if (typeof value === "string") return normalizeOptionalString(value);
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value !== FIT_UINT32_INVALID
  ) {
    return String(value);
  }
  return undefined;
}

function isCreatorDeviceInfo(mesg: DeviceInfoMesgType): boolean {
  if (mesg.deviceIndex === 0 || mesg.deviceIndex === "0") return true;
  if (typeof mesg.deviceIndex === "string") {
    return mesg.deviceIndex.trim().toLowerCase() === "creator";
  }
  return false;
}

function isLocalDeviceInfo(mesg: DeviceInfoMesgType): boolean {
  if (mesg.localDeviceType != null) return true;
  if (mesg.sourceType === 5) return true;
  if (typeof mesg.sourceType === "string") {
    return mesg.sourceType.trim().toLowerCase() === "local";
  }
  return false;
}

function isLocalOpticalHrDevice(mesg: DeviceInfoMesgType): boolean {
  const localType = normalizeOptionalString(mesg.localDeviceType)?.toLowerCase();
  if (localType === "whr" || mesg.localDeviceType === 10) return true;
  const rawType = normalizeOptionalString(mesg.deviceType)?.toLowerCase();
  if (rawType === "whr" || rawType === "wrist_heart_rate") return true;
  return isLocalDeviceInfo(mesg) && mesg.deviceType === 10;
}

function normalizeSensorTypeLabel(label: string): string | undefined {
  const snake = toSnakeCase(label);
  if (!snake) return undefined;
  if (snake === "hr" || snake === "heartrate" || snake === "heart_rate") {
    return "heart_rate";
  }
  if (snake === "power" || snake === "bikepower" || snake === "bike_power") {
    return "bike_power";
  }
  if (snake === "foot_pod" || snake === "footpod") {
    return "footpod";
  }
  if (
    snake === "stridespeeddistance" ||
    snake === "stride_speed_distance"
  ) {
    return "stride_speed_distance";
  }
  return snake;
}

function normalizeExternalSensorType(
  mesg: DeviceInfoMesgType
): string | undefined {
  if (isCreatorDeviceInfo(mesg) || isLocalDeviceInfo(mesg)) return undefined;

  const sourceStr =
    typeof mesg.sourceType === "string"
      ? mesg.sourceType.trim().toLowerCase()
      : undefined;
  const isBle =
    mesg.bleDeviceType != null ||
    mesg.sourceType === 2 ||
    mesg.sourceType === 3 ||
    sourceStr === "bluetooth" ||
    sourceStr === "bluetoothlowenergy" ||
    sourceStr === "bluetooth_low_energy" ||
    sourceStr === "ble";
  const isAntPlus =
    mesg.antplusDeviceType != null ||
    mesg.sourceType === 1 ||
    sourceStr === "antplus" ||
    sourceStr === "ant_plus";

  if (typeof mesg.antplusDeviceType === "string") {
    return normalizeSensorTypeLabel(mesg.antplusDeviceType);
  }
  if (typeof mesg.antplusDeviceType === "number") {
    return ANTPLUS_DEVICE_TYPE_MAP[mesg.antplusDeviceType];
  }

  if (typeof mesg.bleDeviceType === "string") {
    return normalizeSensorTypeLabel(mesg.bleDeviceType);
  }
  if (typeof mesg.bleDeviceType === "number") {
    return BLE_DEVICE_TYPE_MAP[mesg.bleDeviceType];
  }

  if (typeof mesg.antDeviceType === "string") {
    return normalizeSensorTypeLabel(mesg.antDeviceType);
  }

  if (typeof mesg.deviceType === "string") {
    return normalizeSensorTypeLabel(mesg.deviceType);
  }

  if (
    typeof mesg.deviceType === "number" &&
    Number.isFinite(mesg.deviceType) &&
    mesg.deviceType !== FIT_UINT8_INVALID
  ) {
    if (isBle) {
      return BLE_DEVICE_TYPE_MAP[mesg.deviceType];
    }
    if (isAntPlus) {
      return (
        ANTPLUS_DEVICE_TYPE_MAP[mesg.deviceType] ??
        (mesg.deviceType > 0 ? String(mesg.deviceType) : undefined)
      );
    }
    if (
      mesg.sourceType == null &&
      ANTPLUS_DEVICE_TYPE_MAP[mesg.deviceType] !== undefined
    ) {
      return ANTPLUS_DEVICE_TYPE_MAP[mesg.deviceType];
    }
    if (mesg.deviceType > 0) {
      return String(mesg.deviceType);
    }
  }

  return undefined;
}

function isValidHeartRateBpm(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= RECOVERY_HR_MIN_BPM &&
    value <= RECOVERY_HR_MAX_BPM
  );
}

function isRecoveryHrEvent(event: EventMesgType): boolean {
  if (event.event === 21) return true;
  if (typeof event.event !== "string") return false;
  const normalized = event.event.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return normalized === "recoveryhr";
}

function toValidDate(value: Date | string | undefined): Date | undefined {
  if (value == null) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.valueOf()) ? date : undefined;
}

function isValidTemperatureC(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value !== 127 &&
    value !== -128 &&
    value >= FIT_TEMPERATURE_MIN_C &&
    value <= FIT_TEMPERATURE_MAX_C
  );
}

function isValidTrainingEffectValue(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 5
  );
}

/**
 * Normalize FIT workoutRpe into a 1-10 integer scale.
 * Garmin FIT encodes RPE on a 10..100 scale (10 = RPE 1, ..., 100 = RPE 10);
 * non-Garmin producers writing 1..9 directly are rounded and preserved.
 */
export function normalizeFitWorkoutRpe(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  if (raw <= 0 || raw > 100) return undefined;
  const normalized = raw >= 10 ? Math.round(raw / 10) : Math.round(raw);
  return Math.min(10, Math.max(1, normalized));
}

/**
 * Normalize Garmin FIT workoutFeel (0/25/50/75/100 with ±5 tolerance)
 * into a canonical WorkoutFeelLevel.
 */
export function normalizeFitWorkoutFeel(
  raw: unknown
): WorkoutFeelLevel | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  if (raw < 0 || raw > 100) return undefined;
  for (const [anchor, level] of WORKOUT_FEEL_ANCHORS) {
    if (Math.abs(raw - anchor) <= WORKOUT_FEEL_TOLERANCE) {
      return level;
    }
  }
  return undefined;
}

/**
 * Extract primary recording device and attached external sensors summary
 * from FIT deviceInfoMesgs.
 */
export function extractDeviceSummary(
  deviceInfoMesgs?: DeviceInfoMesgType[],
  options?: {
    hasHeartRate?: boolean;
    fallbackCreator?: DeviceInfoMesgType;
  }
): ActivityDeviceSummary | undefined {
  const messages = deviceInfoMesgs ?? [];
  if (messages.length === 0 && !options?.fallbackCreator) {
    return undefined;
  }

  let manufacturer: string | undefined;
  let product: string | number | undefined;
  let productName: string | undefined;
  let softwareVersion: string | undefined;
  let serialNumber: string | undefined;
  let foundCreator = false;
  let hasLocalOpticalHr = false;

  const mergeCreator = (mesg: DeviceInfoMesgType) => {
    foundCreator = true;
    manufacturer ??= normalizeManufacturer(mesg.manufacturer);
    product ??= normalizeProduct(mesg);
    productName ??= normalizeOptionalString(mesg.productName);
    softwareVersion ??= normalizeSoftwareVersion(mesg.softwareVersion);
    serialNumber ??= normalizeSerialNumber(mesg.serialNumber);
  };

  const sensorMap = new Map<string, ActivityDeviceSensor>();

  for (const mesg of messages) {
    if (!mesg) continue;
    if (isCreatorDeviceInfo(mesg)) {
      mergeCreator(mesg);
      continue;
    }
    if (isLocalOpticalHrDevice(mesg)) {
      hasLocalOpticalHr = true;
      continue;
    }
    if (isLocalDeviceInfo(mesg)) {
      continue;
    }

    const sensorDeviceType = normalizeExternalSensorType(mesg);
    if (!sensorDeviceType) continue;

    const sensorManufacturer = normalizeManufacturer(mesg.manufacturer);
    const sensorProduct = normalizeProduct(mesg);
    const sensorProductName = normalizeOptionalString(mesg.productName);
    const antTransmissionType =
      typeof mesg.antTransmissionType === "number" &&
      Number.isFinite(mesg.antTransmissionType) &&
      mesg.antTransmissionType > 0 &&
      mesg.antTransmissionType !== FIT_UINT8_INVALID
        ? mesg.antTransmissionType
        : undefined;

    const deviceIndexKey =
      typeof mesg.deviceIndex === "number" &&
      Number.isFinite(mesg.deviceIndex) &&
      mesg.deviceIndex > 0 &&
      mesg.deviceIndex !== FIT_UINT8_INVALID
        ? `idx:${mesg.deviceIndex}`
        : normalizeOptionalString(mesg.deviceIndex) !== undefined
          ? `idx:${normalizeOptionalString(mesg.deviceIndex)}`
          : undefined;
    const identity =
      deviceIndexKey ??
      normalizeSerialNumber(mesg.serialNumber) ??
      (typeof mesg.antDeviceNumber === "number" &&
      Number.isFinite(mesg.antDeviceNumber) &&
      mesg.antDeviceNumber > 0
        ? `ant:${mesg.antDeviceNumber}`
        : `${sensorManufacturer ?? ""}|${sensorProduct ?? ""}|${sensorProductName ?? ""}`);
    const key = `${sensorDeviceType}::${identity}`;

    const existing = sensorMap.get(key);
    if (existing) {
      if (existing.manufacturer === undefined && sensorManufacturer !== undefined) {
        existing.manufacturer = sensorManufacturer;
      }
      if (existing.product === undefined && sensorProduct !== undefined) {
        existing.product = sensorProduct;
      }
      if (existing.productName === undefined && sensorProductName !== undefined) {
        existing.productName = sensorProductName;
      }
      if (
        existing.antTransmissionType === undefined &&
        antTransmissionType !== undefined
      ) {
        existing.antTransmissionType = antTransmissionType;
      }
    } else {
      sensorMap.set(key, {
        deviceType: sensorDeviceType,
        ...(sensorManufacturer === undefined
          ? {}
          : { manufacturer: sensorManufacturer }),
        ...(sensorProduct === undefined ? {} : { product: sensorProduct }),
        ...(sensorProductName === undefined
          ? {}
          : { productName: sensorProductName }),
        ...(antTransmissionType === undefined ? {} : { antTransmissionType }),
      });
    }
  }

  if (!foundCreator && options?.fallbackCreator) {
    mergeCreator(options.fallbackCreator);
  }

  const sensors = Array.from(sensorMap.values());
  const hasPrimaryMetadata =
    manufacturer !== undefined ||
    product !== undefined ||
    productName !== undefined ||
    softwareVersion !== undefined ||
    serialNumber !== undefined;

  if (!hasPrimaryMetadata && sensors.length === 0 && !hasLocalOpticalHr) {
    return undefined;
  }

  const hasChestStrap = sensors.some(
    (sensor) => sensor.deviceType === "heart_rate"
  );
  const heartRateSource: HeartRateSourceKind = hasChestStrap
    ? "chest_strap"
    : hasLocalOpticalHr && options?.hasHeartRate !== false
      ? "optical"
      : "unknown";

  const hasPowerMeter = sensors.some(
    (sensor) => sensor.deviceType === "bike_power"
  );
  const hasFootPod = sensors.some(
    (sensor) =>
      sensor.deviceType === "stride_speed_distance" ||
      sensor.deviceType === "footpod"
  );

  return {
    ...(manufacturer === undefined ? {} : { manufacturer }),
    ...(product === undefined ? {} : { product }),
    ...(productName === undefined ? {} : { productName }),
    ...(softwareVersion === undefined ? {} : { softwareVersion }),
    ...(serialNumber === undefined ? {} : { serialNumber }),
    sensors,
    heartRateSource,
    hasPowerMeter,
    hasFootPod,
  };
}

/**
 * Extract post-exercise recovery heart rate from FIT eventMesgs
 * (event = 'recoveryHr' | 'recovery_hr' | 21).
 */
export function extractRecoveryHeartRate(
  eventMesgs?: EventMesgType[],
  options?: { endHeartRate?: number }
): ActivityRecoveryHeartRate | undefined {
  if (!eventMesgs?.length) return undefined;

  let matched: { bpm: number; timestamp?: Date } | undefined;
  for (const event of eventMesgs) {
    if (!event || !isRecoveryHrEvent(event)) continue;
    const rawBpm = event.data ?? event.data16;
    if (!isValidHeartRateBpm(rawBpm)) continue;
    matched = {
      bpm: Math.round(rawBpm),
      timestamp: toValidDate(event.timestamp),
    };
  }

  if (!matched) return undefined;

  const endHeartRate = options?.endHeartRate;
  const dropBpm =
    isValidHeartRateBpm(endHeartRate) && endHeartRate >= matched.bpm
      ? Math.round(endHeartRate - matched.bpm)
      : undefined;

  return {
    bpm: matched.bpm,
    ...(matched.timestamp === undefined ? {} : { timestamp: matched.timestamp }),
    ...(dropBpm === undefined ? {} : { dropBpm }),
  };
}

/**
 * Extract validated ambient temperature summary (°C) from FIT session fields,
 * filtering out FIT sint8 sentinel values (127 / -128) and out-of-range values.
 */
export function extractTemperatureSummary(
  sessionMesg?: Pick<
    SessionMesgType,
    "avgTemperature" | "maxTemperature" | "minTemperature"
  >
): ActivityTemperatureSummary | undefined {
  if (!sessionMesg) return undefined;
  const avg = isValidTemperatureC(sessionMesg.avgTemperature)
    ? sessionMesg.avgTemperature
    : undefined;
  const max = isValidTemperatureC(sessionMesg.maxTemperature)
    ? sessionMesg.maxTemperature
    : undefined;
  const min = isValidTemperatureC(sessionMesg.minTemperature)
    ? sessionMesg.minTemperature
    : undefined;

  if (avg === undefined && max === undefined && min === undefined) {
    return undefined;
  }

  return {
    ...(avg === undefined ? {} : { avg }),
    ...(max === undefined ? {} : { max }),
    ...(min === undefined ? {} : { min }),
  };
}

/**
 * Extract validated aerobic and anaerobic training effect (0.0..5.0)
 * from FIT session fields.
 */
export function extractTrainingEffect(
  sessionMesg?: Pick<
    SessionMesgType,
    "totalTrainingEffect" | "totalAnaerobicTrainingEffect"
  >
): ActivityTrainingEffect | undefined {
  if (!sessionMesg) return undefined;
  const aerobic = isValidTrainingEffectValue(sessionMesg.totalTrainingEffect)
    ? sessionMesg.totalTrainingEffect
    : undefined;
  const anaerobic = isValidTrainingEffectValue(
    sessionMesg.totalAnaerobicTrainingEffect
  )
    ? sessionMesg.totalAnaerobicTrainingEffect
    : undefined;

  if (aerobic === undefined && anaerobic === undefined) {
    return undefined;
  }

  return {
    ...(aerobic === undefined ? {} : { aerobic }),
    ...(anaerobic === undefined ? {} : { anaerobic }),
  };
}

function findFallbackCreatorDevice(
  deviceInfoMesgs?: DeviceInfoMesgType[]
): DeviceInfoMesgType | undefined {
  if (!deviceInfoMesgs?.length) return undefined;
  const creators = deviceInfoMesgs.filter(
    (mesg) => mesg != null && isCreatorDeviceInfo(mesg)
  );
  if (creators.length === 0) return undefined;

  const merged: DeviceInfoMesgType = { deviceIndex: 0 };
  for (const creator of creators) {
    merged.manufacturer ??= creator.manufacturer;
    merged.garminProduct ??= creator.garminProduct;
    merged.faveroProduct ??= creator.faveroProduct;
    merged.product ??= creator.product;
    merged.productName ??= creator.productName;
    merged.softwareVersion ??= creator.softwareVersion;
    merged.serialNumber ??= creator.serialNumber;
  }
  return merged;
}

function hasValidSessionHeartRate(
  sessionMesg: SessionMesgType,
  laps: ActivityLapType[]
): boolean {
  if (
    isValidHeartRateBpm(sessionMesg.avgHeartRate) ||
    isValidHeartRateBpm(sessionMesg.maxHeartRate) ||
    isValidHeartRateBpm(sessionMesg.minHeartRate)
  ) {
    return true;
  }
  for (const lap of laps) {
    for (const record of lap.records ?? []) {
      if (isValidHeartRateBpm(record.heartRate)) return true;
    }
  }
  return false;
}

function findSessionEndHeartRate(laps: ActivityLapType[]): number | undefined {
  const allRecords: ActivityRecordType[] = [];
  for (const lap of laps) {
    for (const record of lap.records ?? []) {
      allRecords.push(record);
    }
  }
  if (allRecords.length === 0) return undefined;

  let lastRecordMs: number | undefined;
  for (let i = allRecords.length - 1; i >= 0; i--) {
    const ts = toValidDate(allRecords[i]?.timestamp);
    if (ts) {
      lastRecordMs = ts.valueOf();
      break;
    }
  }

  for (let i = allRecords.length - 1; i >= 0; i--) {
    const record = allRecords[i];
    if (!record || !isValidHeartRateBpm(record.heartRate)) continue;
    const recordDate = toValidDate(record.timestamp);
    if (
      lastRecordMs !== undefined &&
      recordDate !== undefined &&
      lastRecordMs - recordDate.valueOf() > RECOVERY_HR_END_LOOKBACK_MS
    ) {
      return undefined;
    }
    return record.heartRate;
  }

  return undefined;
}

/**
 * FIT to ActivityType converter
 */
export class FITToActivityConverter extends BaseActivityConverter {
  name = "fit-to-activity-converter";
  supportedTags = ["fit"];

  convert(ast: TokenAST, context: ActivityContext): FileType | undefined {
    if (context.sourceFormat !== "fit") return undefined;

    const fit = context.sourceData as FITFileType;
    return this.convertFIT(fit);
  }

  private convertFIT(fit: FITFileType): FileType {
    const obj: FileType = {
      metadata: {
        originType: "FIT",
        fileType: "fit",
      },
      activities: [],
    };

    if (fit.sessionMesgs?.length) {
      const isSingleSession = fit.sessionMesgs.length === 1;
      const fallbackCreator = findFallbackCreatorDevice(fit.deviceInfoMesgs);

      obj.activities = fit.sessionMesgs.map((sessionMesg, index) => {
        const {
          deviceInfoMesgs: attachedDeviceInfos,
          eventMesgs: attachedEvents,
          ...restSessionMesg
        } = sessionMesg;

        const laps = this.convertFITLap2Trackseg(sessionMesg?.lapMesgs);
        const sessionDeviceInfos =
          attachedDeviceInfos ??
          (isSingleSession ? fit.deviceInfoMesgs : undefined);
        const sessionEvents =
          attachedEvents ?? (isSingleSession ? fit.eventMesgs : undefined);

        const hasHeartRate = hasValidSessionHeartRate(sessionMesg, laps);
        const endHeartRate = findSessionEndHeartRate(laps);

        const normalizedRpe = normalizeFitWorkoutRpe(sessionMesg?.workoutRpe);
        const normalizedFeel = normalizeFitWorkoutFeel(
          sessionMesg?.workoutFeel
        );
        const deviceSummary = extractDeviceSummary(sessionDeviceInfos, {
          hasHeartRate,
          fallbackCreator,
        });
        const recoveryHeartRate = extractRecoveryHeartRate(sessionEvents, {
          endHeartRate,
        });
        const temperatureSummary = extractTemperatureSummary(sessionMesg);
        const trainingEffect = extractTrainingEffect(sessionMesg);

        return {
          index,
          ...restSessionMesg,
          // 对坐标进行转换
          startPositionLat: normalizeFitSemicircleToDegrees(
            sessionMesg?.startPositionLat
          ),
          startPositionLong: normalizeFitSemicircleToDegrees(
            sessionMesg?.startPositionLong
          ),
          endPositionLat: normalizeFitSemicircleToDegrees(
            sessionMesg?.endPositionLat
          ),
          endPositionLong: normalizeFitSemicircleToDegrees(
            sessionMesg?.endPositionLong
          ),
          laps,
          strengthSets: this.convertFITStrengthSets(sessionMesg?.setMesgs),
          ...(normalizedRpe === undefined ? {} : { normalizedRpe }),
          ...(normalizedFeel === undefined ? {} : { normalizedFeel }),
          ...(deviceSummary === undefined ? {} : { deviceSummary }),
          ...(recoveryHeartRate === undefined ? {} : { recoveryHeartRate }),
          ...(temperatureSummary === undefined ? {} : { temperatureSummary }),
          ...(trainingEffect === undefined ? {} : { trainingEffect }),
        };
      });
    } else if (fit.courseMesgs?.length) {
      obj.routes = fit.courseMesgs.map((courseMesg, index) => ({
        index,
        ...courseMesg,
        records: this.convertLap2Points(courseMesg?.lapMesgs),
      }));
    }
    return obj;
  }

  private convertFITStrengthSets(
    sets?: import("../FIT/types.js").SetMesgType[]
  ): import("../types.js").ActivityStrengthSetType[] {
    return (sets ?? []).map((set, index) => {
      const categories = Array.isArray(set.category)
        ? set.category
        : set.category == null
          ? []
          : [set.category];
      const subtypes = Array.isArray(set.categorySubtype)
        ? set.categorySubtype
        : set.categorySubtype == null
          ? []
          : [set.categorySubtype];
      const exercises = categories.map((category, categoryIndex) => {
        const rawSubtype = subtypes[categoryIndex];
        const categorySubtype =
          typeof rawSubtype === "number" && Number.isFinite(rawSubtype)
            ? rawSubtype
            : undefined;
        const categoryName = String(category);
        const profileType = `${categoryName}ExerciseName`;
        const profileNames = Profile.types?.[profileType] as
          | Record<number, string>
          | undefined;
        return {
          category,
          ...(categorySubtype === undefined ? {} : { categorySubtype }),
          ...(categorySubtype === undefined || !profileNames?.[categorySubtype]
            ? {}
            : { name: profileNames[categorySubtype] }),
        };
      });
      return {
        ...set,
        index,
        exercises,
      };
    });
  }
  /**
   * 将 FIT 的 recordMesg 转为 ActivityRecordType
   * @param point
   * @param idx
   * @returns
   */
  protected convertPoint(
    point: RecordMesgType,
    idx?: number,
    lapIdx?: number
  ): ActivityRecordType | undefined {
    const {
      positionLong,
      positionLat,
      altitude,
      enhancedAltitude,
      enhancedSpeed,
      speed,
      ...rest
    } = point;

    const rawLat =
      positionLat ?? (point as RecordMesgType & { position_lat?: number }).position_lat;
    const rawLong =
      positionLong ??
      (point as RecordMesgType & { position_long?: number }).position_long;

    return {
      lapIndex: lapIdx || 0,
      index: idx || 0,
      positionLat: normalizeFitSemicircleToDegrees(rawLat),
      positionLong: normalizeFitSemicircleToDegrees(rawLong),
      altitude,
      enhancedAltitude,
      speed,
      enhancedSpeed,
      ...rest,
    };
  }
  /**
   *
   * @param laps
   * @returns
   */
  private convertFITLap2Trackseg(laps?: LapMesgType[]): ActivityLapType[] {
    const routeSeg: ActivityLapType[] = [];
    if (!laps?.length) return [];
    for (let i = 0; i < laps.length; i++) {
      const lap = laps[i];
      const records =
        lap?.recordMesgs
          ?.map((record, idx) => this.convertPoint(record, idx, i))
          .filter((point) => point !== undefined) || [];
      const lengthMesgs: ActivityLengthType[] =
        lap?.lengthMesgs?.map((length, idx) => ({
          ...length,
          index: idx,
        })) || [];

      routeSeg.push({
        index: i,
        ...lap,
        // 对坐标数据进行转换
        startPositionLat: normalizeFitSemicircleToDegrees(lap?.startPositionLat),
        startPositionLong: normalizeFitSemicircleToDegrees(
          lap?.startPositionLong
        ),
        endPositionLat: normalizeFitSemicircleToDegrees(lap?.endPositionLat),
        endPositionLong: normalizeFitSemicircleToDegrees(lap?.endPositionLong),
        records: records,
        lengths: lengthMesgs,
      });
    }
    return routeSeg;
  }

  private convertLap2Points(laps?: LapMesgType[]): ActivityRecordType[] {
    let res: ActivityRecordType[] = [];
    if (!laps?.length) return [];

    for (let i = 0; i < laps.length; i++) {
      const lap = laps[i];
      const points =
        lap.recordMesgs
          ?.map((record, idx) => this.convertPoint(record, idx, i))
          .filter(
            (point): point is ActivityRecordType => point !== undefined
          ) || [];
      if (points.length) {
        res = [...res, ...points];
      }
    }
    return res;
  }
}

// ============ TCX Converter ============

/**
 * TCX to ActivityType converter
 */
export class TCXToActivityConverter extends BaseActivityConverter {
  name = "tcx-to-activity-converter";
  supportedTags = ["tcx"];

  private sourceTime(value: string | Date | undefined): Date | undefined {
    if (!value) return undefined;
    const parsed = dayjs(value);
    return parsed.isValid() ? parsed.toDate() : undefined;
  }

  convert(ast: TokenAST, context: ActivityContext): FileType | undefined {
    if (context.sourceFormat !== "tcx") return undefined;

    const tcx = context.sourceData as TCXFileType;
    return this.convertTCX(tcx);
  }

  private convertTCX(tcx: TCXFileType): FileType {
    const obj: FileType = {
      metadata: {
        originType: "TCX",
        fileType: "tcx",
      },
      activities: [],
    };

    if (tcx.Activities?.Activity?.length) {
      obj.activities = tcx.Activities.Activity.map((activity, index) =>
        this.convertTCXActivityToActivity(activity, index)
      );
    }

    const rawCourses = tcx.Courses?.Course;
    const courseList: CourseType[] =
      rawCourses == null
        ? []
        : Array.isArray(rawCourses)
          ? rawCourses
          : [rawCourses];
    if (courseList.length) {
      obj.routes = courseList.map((course, idx) =>
        this.convertTCXCourseToRoute(course, idx)
      );
    }
    return obj;
  }

  /**
   * TCX Course → FileType.routes（每条 Course 对应一条 route lap）
   */
  private convertTCXCourseToRoute(
    course: CourseType,
    idx: number
  ): ActivityLapType {
    const records: ActivityRecordType[] = [];
    let ptIdx = 0;

    const asTrackArray = (
      t: TrackType | TrackType[] | undefined
    ): TrackType[] => {
      if (t == null) return [];
      return Array.isArray(t) ? t : [t];
    };

    const pushTracks = (tracks?: TrackType[]) => {
      for (const tr of tracks ?? []) {
        for (const tp of tr.Trackpoint ?? []) {
          if (tp == null || tp.Time === undefined) continue;
          records.push(this.convertPoint(tp, ptIdx++, idx));
        }
      }
    };

    pushTracks(asTrackArray(course.Track as TrackType | TrackType[] | undefined));
    const laps = course.Lap == null ? [] : Array.isArray(course.Lap) ? course.Lap : [course.Lap];
    for (const lap of laps) {
      const lapExt = lap as TCXActivityLapType & { Track?: TrackType | TrackType[] };
      pushTracks(asTrackArray(lapExt.Track));
    }

    let seq = records.length;
    const baseCue: Dayjs =
      records[0]?.timestamp != null
        ? dayjs(records[0].timestamp)
        : dayjs("2000-01-01T00:00:00Z");

    const coursePoints =
      course.CoursePoint == null
        ? []
        : Array.isArray(course.CoursePoint)
          ? course.CoursePoint
          : [course.CoursePoint];
    for (const cp of coursePoints) {
      const rec = this.convertTCXCoursePointToRecord(cp, seq++, idx, baseCue);
      if (rec) records.push(rec);
    }

    const metricsAggregator = new MetricsAggregator();
    const aggregatedData =
      records.length > 0
        ? metricsAggregator.calculateRecordsAggMetrics(records)
        : { records };

    return {
      index: idx,
      messageIndex: idx,
      routeName: course.Name,
      ...aggregatedData,
      records: aggregatedData?.records ?? records,
      lengths: [],
    } as ActivityLapType;
  }

  private convertTCXCoursePointToRecord(
    cp: CoursePointType,
    ptIdx: number,
    lapIdx: number,
    baseTime: Dayjs
  ): ActivityRecordType | undefined {
    const lat = cp.Position?.LatitudeDegrees
      ? Number(cp.Position.LatitudeDegrees)
      : undefined;
    const lon = cp.Position?.LongitudeDegrees
      ? Number(cp.Position.LongitudeDegrees)
      : undefined;
    if (
      lat == null &&
      lon == null &&
      cp.AltitudeMeters == null
    ) {
      return undefined;
    }
    const t =
      typeof cp.Time === "number" && Number.isFinite(cp.Time)
        ? baseTime.add(cp.Time, "second").toDate()
        : baseTime.add(ptIdx, "second").toDate();
    return {
      lapIndex: lapIdx,
      index: ptIdx,
      positionLat: lat,
      positionLong: lon,
      altitude: cp.AltitudeMeters,
      timestamp: t,
    };
  }

  /**
   * 将 tcx 的 activity 转为 ActivityType
   * @param activity
   */
  private convertTCXActivityToActivity(
    activity: TCXActivityType,
    idx: number,
  ): ActivityType {
    const laps =
      activity.Lap?.map((lap, segIdx) =>
        this.convertTCXLap2Lap(
          lap,
          segIdx,
          segIdx === 0 ? this.sourceTime(activity.Id) : undefined,
        ),
      ) || [];
    // 聚合数据
    const aggregatedData = new MetricsAggregator().calculateLapAggMetrics(laps);
    const sumLapField = (
      field:
        | "totalCalories"
        | "totalDistance"
        | "totalElapsedTime"
        | "totalTimerTime",
    ) =>
      laps.some((lap) => lap[field] != null)
        ? laps.reduce((sum, lap) => sum + (lap[field] ?? 0), 0)
        : undefined;
    return {
      index: idx,
      messageIndex: idx,
      sport: activity.Sport?.toLowerCase(),
      laps: laps,
      ...aggregatedData,
      startTime: aggregatedData?.startTime ?? this.sourceTime(activity.Id),
      // The generic aggregator's current-date fallback is not source evidence.
      timestamp:
        aggregatedData?.endTime ??
        aggregatedData?.startTime ??
        this.sourceTime(activity.Id),
      totalCalories: sumLapField("totalCalories"),
      totalDistance: sumLapField("totalDistance"),
      totalElapsedTime: sumLapField("totalElapsedTime"),
      totalTimerTime: sumLapField("totalTimerTime"),
    };
  }

  /**
   * 将 TCX Lap 转为 ActivityLapType
   * @param lap
   * @param idx
   * @returns
   */
  private convertTCXLap2Lap(
    lap: TCXActivityLapType,
    idx: number,
    fallbackStart?: Date,
  ): ActivityLapType {
    // 将 track point 提取出来
    const allPoints = lap?.Track?.flatMap((track) => track.Trackpoint) || [];
    const points =
      allPoints
        ?.filter(
          (point: TrackpointType | undefined): point is TrackpointType =>
            point !== undefined && point.Time !== undefined,
        )
        .map((point: TrackpointType, ptIdx: number) =>
          this.convertPoint(point, ptIdx, idx),
        ) || [];

    const metricsAggregator = new MetricsAggregator();
    const aggregatedData = metricsAggregator.calculateRecordsAggMetrics(points);
    const records = aggregatedData?.records ?? [];
    const validTimes = records
      .map((record) => this.sourceTime(record.timestamp))
      .filter((time): time is Date => time != null);
    const startTime =
      this.sourceTime(lap.StartTime) ?? fallbackStart ?? validTimes[0];
    const lastTime = validTimes.at(-1);
    const summaryValue = (value: number | undefined) =>
      value != null && Number.isFinite(value) && value >= 0 ? value : undefined;
    const timerTime = summaryValue(lap.TotalTimeSeconds);
    const recordElapsed =
      startTime && lastTime
        ? Math.max(0, (lastTime.valueOf() - startTime.valueOf()) / 1000)
        : undefined;
    const elapsed =
      timerTime == null
        ? recordElapsed
        : Math.max(timerTime, recordElapsed ?? 0);
    const endTime =
      startTime && elapsed != null
        ? new Date(startTime.valueOf() + elapsed * 1000)
        : lastTime;
    const heartRates = records
      .map((record) => record.heartRate)
      .filter(
        (value): value is number =>
          value != null && Number.isFinite(value) && value > 0,
      );
    return {
      index: idx,
      messageIndex: idx,
      ...aggregatedData,
      startTime,
      endTime,
      timestamp: endTime ?? startTime,
      totalElapsedTime: elapsed,
      totalTimerTime: timerTime,
      totalDistance:
        summaryValue(lap.DistanceMeters) ?? aggregatedData?.totalDistance,
      totalCalories: summaryValue(lap.Calories),
      maxSpeed: summaryValue(lap.MaximumSpeed) ?? aggregatedData?.maxSpeed,
      avgHeartRate:
        summaryValue(lap.AverageHeartRateBpm) ??
        (heartRates.length
          ? heartRates.reduce((sum, value) => sum + value, 0) /
            heartRates.length
          : undefined),
      maxHeartRate:
        summaryValue(lap.MaximumHeartRateBpm) ??
        (heartRates.length
          ? heartRates.reduce((max, value) => Math.max(max, value), -Infinity)
          : undefined),
      minHeartRate: heartRates.length
        ? heartRates.reduce((min, value) => Math.min(min, value), Infinity)
        : undefined,
      records,
      lengths: [],
    };
  }

  protected convertPoint(
    point: TrackpointType,
    idx?: number,
    lapIdx?: number,
  ): ActivityRecordType {
    const { Position, Time, DistanceMeters, AltitudeMeters } = point;

    return {
      lapIndex: lapIdx || 0,
      index: idx || 0,
      positionLat: Position?.LatitudeDegrees
        ? Number(Position!.LatitudeDegrees)
        : undefined,
      positionLong: Position?.LongitudeDegrees
        ? Number(Position!.LongitudeDegrees)
        : undefined,
      timestamp: this.sourceTime(Time),
      distance: DistanceMeters,
      altitude: AltitudeMeters,
      heartRate: point.HeartRateBpm,
    };
  }
}
