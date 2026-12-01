import { getDistance } from "geolib";
import { TrackSwapError } from "../errors.js";
import { Sport, SubSport } from "./types/message_index_type.js";
import type { CoursePlan } from "./encoderCourse.js";
import type { ActivityRecordType, FileType } from "../types.js";

const FIT_EPOCH = Date.UTC(1989, 11, 31);
const FIT_ABSOLUTE_TIME_MIN = FIT_EPOCH + 0x10000000 * 1000;
const FIT_INVALID_TIME = FIT_EPOCH + 0xffffffff * 1000;
const COURSE_TIME_START = Date.UTC(2000, 0, 1);

function hasCoordinates(
  record: ActivityRecordType
): record is ActivityRecordType & {
  positionLat: number;
  positionLong: number;
} {
  const { positionLat: latitude, positionLong: longitude } = record;
  return (
    typeof latitude === "number" &&
    latitude >= -90 &&
    latitude <= 90 &&
    typeof longitude === "number" &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function enumValue<T extends Record<string, string | number>>(
  enumType: T,
  raw?: string
): number | undefined {
  if (!raw) return undefined;
  const normalized = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();

  for (const key of Object.keys(enumType)) {
    if (!Number.isNaN(Number(key)) || key.toUpperCase() !== normalized) {
      continue;
    }
    const value = enumType[key as keyof T];
    return typeof value === "number" ? value : undefined;
  }
  return undefined;
}

function courseName(file: FileType): string {
  const fileName = file.metadata?.fileName?.trim();
  if (fileName) return fileName;
  const originType = file.metadata?.originType;
  return originType ? `${originType.toLowerCase()}-course` : "course";
}

export function buildCoursePlanFromActivity(file: FileType): CoursePlan {
  const activity = file.activities?.[0];
  const sourceRecords: ActivityRecordType[] = [
    ...(file.activities?.flatMap((item) => item.laps ?? []) ?? []).flatMap(
      (lap) => lap.records ?? []
    ),
    ...(file.routes?.flatMap((route) => route.records ?? []) ?? []),
    ...(file.points ?? [])
  ];
  const points = sourceRecords.filter(hasCoordinates).map((record) => ({
    record,
    time: record.timestamp == null ? NaN : new Date(record.timestamp).getTime()
  }));
  if (!points.length) {
    throw new TrackSwapError(
      "COURSE_COORDINATES_REQUIRED",
      "FIT Course requires usable GPS coordinates",
      { format: "fit" }
    );
  }

  const minimum =
    file.metadata?.originType === "FIT" ? FIT_EPOCH : FIT_ABSOLUTE_TIME_MIN;
  const inRange = (time: number) => time >= minimum && time < FIT_INVALID_TIME;
  const hasSourceTimeline = points.every(({ time }) => Number.isFinite(time));
  if (hasSourceTimeline) points.sort((left, right) => left.time - right.time);
  const keepSourceTimes =
    hasSourceTimeline && points.every(({ time }) => inRange(time));
  const sourceStart = points[0].time;
  const firstDistance = points[0].record.distance;
  const initialDistance =
    hasSourceTimeline && Number.isFinite(firstDistance) ? firstDistance! : 0;

  // A course can use any valid time origin. Preserve complete intervals and
  // use point order for routes that have no complete timeline.
  let distance = 0;
  let previous: { latitude: number; longitude: number } | undefined;
  const records = points.map(({ record, time }, index) => {
    const timestamp = keepSourceTimes
      ? time
      : COURSE_TIME_START +
        (hasSourceTimeline ? time - sourceStart : index * 1000);
    if (!inRange(timestamp)) {
      throw new TrackSwapError(
        "COURSE_TIMESTAMPS_OUT_OF_RANGE",
        "FIT cannot represent the course timeline",
        { format: "fit" }
      );
    }
    // The maximum signed semicircle is reserved for missing data.
    const longitude = record.positionLong;
    const position = {
      latitude: record.positionLat,
      longitude:
        Math.round((longitude * 0x80000000) / 180) >= 0x7fffffff
          ? -180
          : longitude
    };
    const recordedDistance = (record.distance ?? NaN) - initialDistance;
    if (previous) {
      if (
        hasSourceTimeline &&
        Number.isFinite(recordedDistance) &&
        recordedDistance >= distance
      ) {
        distance = recordedDistance;
      } else if (
        previous.latitude !== position.latitude ||
        previous.longitude !== position.longitude
      ) {
        distance += getDistance(previous, position, 0.01);
      }
    }
    // Record distance uses hundredths of a metre in an unsigned 32-bit field.
    if (Math.round(distance * 100) >= 0xffffffff) {
      throw new TrackSwapError(
        "COURSE_DISTANCE_OUT_OF_RANGE",
        "FIT cannot represent the cumulative course distance",
        { format: "fit" }
      );
    }
    previous = position;
    return {
      ...position,
      timestamp: new Date(timestamp),
      distance,
      altitude: record.enhancedAltitude ?? record.altitude,
      speed: hasSourceTimeline
        ? (record.enhancedSpeed ?? record.speed)
        : undefined
    };
  });

  return {
    name: courseName(file),
    sport: enumValue(Sport, activity?.sport) ?? Sport.CYCLING,
    subSport: enumValue(SubSport, activity?.subSport) ?? SubSport.GENERIC,
    records,
    timeCreated: records[0].timestamp
  };
}
