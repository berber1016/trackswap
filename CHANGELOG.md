# Changelog

## 0.3.0 — 2026-12-15

- Attach FIT `deviceInfoMesgs` and `eventMesgs` per session in `SessionStructurePlugin` (full attachment for single-session activities and timestamp-window partitioning for multi-session activities such as triathlon).
- Add backwards-compatible normalized FIT activity fields on `ActivityType`: `normalizedRpe` (1–10 integer), `normalizedFeel` (`very_weak` | `weak` | `normal` | `strong` | `very_strong`), `deviceSummary` (primary device, deduplicated external sensors, `heartRateSource`, `hasPowerMeter`, `hasFootPod`), `recoveryHeartRate` (validated `recovery_hr`/`recoveryHr` event with optional `dropBpm`), `temperatureSummary` (filtering FIT `127`/`-128` sentinels), and `trainingEffect` (`aerobic` / `anaerobic` within `0..5`).
- Export `WorkoutFeelLevel`, `HeartRateSourceKind`, `ActivityDeviceSensor`, `ActivityDeviceSummary`, `ActivityRecoveryHeartRate`, `ActivityTemperatureSummary`, `ActivityTrainingEffect`, `EventMesgType`, and `DeviceInfoMesgType` from the package root.
- Add comprehensive unit and end-to-end FIT tests covering all normalized metrics, sentinel filtering, multi-session ownership, and backwards compatibility.

## 0.2.9 — 2026-12-01

- Fix FIT activity export failing on decoded records containing `enhancedAltitude` or `enhancedSpeed` by defining their standard FIT fields and using the correct field names.
- Encode enhanced altitude and speed with their full uint32 ranges and official scale/offset; prefer enhanced values so base-field component expansion cannot overwrite them.
- Add eight Garmin-verified regressions for FIT re-encoding, zero and fractional values, negative altitude, maximum valid values, enhanced-only fields, and conflicting base values.

## 0.2.8

- Re-encode existing FIT Course files with `encodeCourse()`, preserving route records, course points and their original message order.
- Build FIT navigation courses from untimed and partially timed routes and preserve complete source time intervals.

## 0.2.7 — 2026-11-14

- Fix FIT activity distance encoding: values in metres are now stored at the FIT scale of 100, instead of 1000. This also corrects lap and session total distances.
- Fix FIT activity speed encoding: values in metres per second are now stored at the FIT scale of 1000, instead of 100.
- Add regression tests for GPX and TCX conversions, including indoor TCX, zero and fractional values, field limits, and the separate FIT course encoder. Generated files are checked with the Garmin FIT SDK.
