import { Decoder, Encoder, Profile, Stream } from "@garmin/fitsdk";
import { isDeepStrictEqual } from "node:util";
import { TrackSwapError } from "../errors.js";
import { normalizeFitSemicircleToDegrees } from "../util.js";
import { FITFile } from "./types/file.js";

const REPLAY_OPTIONS = {
  expandSubFields: false,
  expandComponents: false,
  convertTypesToStrings: false,
  convertDateTimesToDates: false,
  mergeHeartRates: false
};

/** Re-encode native navigation messages without projecting them onto an activity. */
export function reencodeFitCourse(content: Buffer): Buffer {
  const decoder = new Decoder(Stream.fromBuffer(content));
  const invalidInput = () =>
    new TrackSwapError("DECODE_FAILED", "Invalid FIT Course file", {
      format: "fit"
    });
  if (!decoder.checkIntegrity()) throw invalidInput();

  const encoder = new Encoder();
  const entries: Array<[number, Record<string, unknown>]> = [];
  const { messages, errors } = decoder.read({
    ...REPLAY_OPTIONS,
    mesgListener: (id: number, message: Record<string, unknown>) =>
      entries.push([id, message]),
    fieldDescriptionListener: (
      key: number,
      developer: object,
      field: object
    ) => {
      encoder.addDeveloperField(key, developer, field);
    }
  });
  if (
    errors.length ||
    messages.fileIdMesgs?.length !== 1 ||
    messages.fileIdMesgs[0].type !== FITFile.COURSE ||
    !messages.courseMesgs?.length
  ) {
    throw invalidInput();
  }
  if (
    !messages.recordMesgs?.some(
      ({
        positionLat,
        positionLong
      }: {
        positionLat?: number;
        positionLong?: number;
      }) => {
        const latitude = normalizeFitSemicircleToDegrees(positionLat);
        return (
          latitude !== undefined &&
          Math.abs(latitude) <= 90 &&
          normalizeFitSemicircleToDegrees(positionLong) !== undefined
        );
      }
    )
  ) {
    throw new TrackSwapError(
      "COURSE_COORDINATES_REQUIRED",
      "FIT Course requires usable GPS coordinates"
    );
  }

  let output: Buffer;
  try {
    for (const [id, message] of entries) {
      // The SDK can reuse a local definition even when the field order differs.
      const ordered = Object.keys(message)
        .sort()
        .map((name) => [name, message[name]]);
      encoder.onMesg(id, Object.fromEntries(ordered));
    }
    output = Buffer.from(encoder.close());
  } catch {
    throw new TrackSwapError(
      "COURSE_OUTPUT_INVALID",
      "FIT Course encoding failed"
    );
  }

  const { FILE_ID, COURSE, LAP, EVENT, RECORD, COURSE_POINT } = Profile.MesgNum;
  const navigationIds = new Set<number>([
    FILE_ID,
    COURSE,
    LAP,
    EVENT,
    RECORD,
    COURSE_POINT
  ]);
  const verification = new Decoder(Stream.fromBuffer(output));
  if (!verification.checkIntegrity()) {
    throw new TrackSwapError(
      "COURSE_OUTPUT_INVALID",
      "Generated FIT Course failed integrity check"
    );
  }
  const actual: typeof entries = [];
  const decoded = verification.read({
    ...REPLAY_OPTIONS,
    mesgListener: (id: number, message: Record<string, unknown>) => {
      if (navigationIds.has(id)) actual.push([id, message]);
    }
  });
  if (
    decoded.errors.length ||
    !isDeepStrictEqual(
      actual,
      entries.filter(([id]) => navigationIds.has(id))
    )
  ) {
    throw new TrackSwapError(
      "COURSE_OUTPUT_INVALID",
      "FIT Course navigation messages changed"
    );
  }
  return output;
}
