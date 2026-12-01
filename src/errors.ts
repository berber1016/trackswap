import type { TrackFormat } from "./document.js";

export type TrackSwapErrorCode =
  | "FORMAT_UNKNOWN"
  | "FORMAT_UNSUPPORTED"
  | "DECODE_FAILED"
  | "FIT_ACTIVITY_DATA_LOSS"
  | "ACTIVITY_NOT_FOUND"
  | "ENCODE_FAILED"
  | "COURSE_COORDINATES_REQUIRED"
  | "COURSE_DISTANCE_OUT_OF_RANGE"
  | "COURSE_TIMESTAMPS_OUT_OF_RANGE"
  | "COURSE_OUTPUT_INVALID"
  | "ADAPTER_CONFLICT"
  | "DISPOSED";

export class TrackSwapError extends Error {
  readonly code: TrackSwapErrorCode;
  readonly format?: TrackFormat;
  readonly cause?: unknown;

  constructor(
    code: TrackSwapErrorCode,
    message: string,
    options: { format?: TrackFormat; cause?: unknown } = {}
  ) {
    super(message);
    this.name = "TrackSwapError";
    this.code = code;
    this.format = options.format;
    this.cause = options.cause;
  }
}

export function asTrackSwapError(
  error: unknown,
  code: TrackSwapErrorCode,
  message: string,
  format?: TrackFormat
): TrackSwapError {
  if (error instanceof TrackSwapError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new TrackSwapError(code, `${message}: ${detail}`, {
    format,
    cause: error,
  });
}
