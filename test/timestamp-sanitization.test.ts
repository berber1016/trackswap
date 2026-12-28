/// <reference path="../src/types/@garmin__fitsdk.d.ts" />

import assert from "node:assert/strict";
import test from "node:test";
import { Decoder, Encoder, Profile, Stream } from "@garmin/fitsdk";
import TrackSwap, {
  FIT_TIMESTAMP_INVALID_UINT32,
  sanitizeActivityTimestamps,
  type FileType,
} from "../src/index.js";

const REFERENCE_NOW = new Date("2026-12-28T03:00:00.000Z");

function degToSemicircles(deg: number): number {
  return Math.round(deg * (2 ** 31 / 180));
}

/**
 * Builds a 1:1 binary FIT reproduction of the real French cyclist's
 * iGPSPORT (product=51, sw=1.09) cold-start RTC bug:
 * - rn = 0..3: 2016-09-12T22:06:32Z..35Z, distance=0, speed=0 (indoor cold start)
 * - rn = 4..7270 (7,267 rows): 2026-12-27T08:15:06Z..11:04:13Z (10,147s wall-clock,
 *   9 normal 64s-706s pauses, 22.4 km, 100% speed/cadence, ~99.66% GPS)
 * - session & lap 0 polluted by the 4 old RTC records:
 *   startTime=2016-09-12T22:06:32Z, timestamp=2026-12-27T11:04:13Z,
 *   totalElapsedTime=2,529,042.8s, totalTimerTime=7,231.0s
 */
function buildIGpsport8352FitBuffer(): Buffer {
  const coldStartBaseMs = Date.parse("2016-09-12T22:06:32.000Z");
  const rideStartMs = Date.parse("2026-12-27T08:15:06.000Z");
  const rideEndMs = Date.parse("2026-12-27T11:04:13.000Z"); // rideStart + 10,147s

  // 9 realistic traffic-light / café pauses summing to 2,881s so that:
  // 7,267 1Hz samples (7,266 1-second steps) + 2,881s of extra pause time = 10,147s exact span!
  const pauseSpec: Array<{ atSample: number; extraGapSeconds: number }> = [
    { atSample: 600, extraGapSeconds: 64 },
    { atSample: 1400, extraGapSeconds: 120 },
    { atSample: 2200, extraGapSeconds: 310 },
    { atSample: 3100, extraGapSeconds: 706 },
    { atSample: 4000, extraGapSeconds: 245 },
    { atSample: 4900, extraGapSeconds: 480 },
    { atSample: 5600, extraGapSeconds: 390 },
    { atSample: 6300, extraGapSeconds: 410 },
    { atSample: 6900, extraGapSeconds: 156 },
  ];
  const pauseMap = new Map(pauseSpec.map((p) => [p.atSample, p.extraGapSeconds]));

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "igpsport",
    product: 51,
    serialNumber: 83520001,
    timeCreated: new Date(coldStartBaseMs),
  });
  encoder.onMesg(Profile.MesgNum.FILE_CREATOR, {
    softwareVersion: 109,
  });

  // rn = 0..3: indoor cold start before GPS lock (RTC stuck in 2016)
  for (let i = 0; i < 4; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(coldStartBaseMs + i * 1000),
      distance: 0,
      speed: 0,
    });
  }

  // rn = 4..7270: 7,267 genuine cycling records
  const totalRideSamples = 7267;
  let elapsedOffsetSeconds = 0;
  for (let i = 0; i < totalRideSamples; i++) {
    if (i > 0) {
      elapsedOffsetSeconds += 1 + (pauseMap.get(i) ?? 0);
    }
    const timestamp = new Date(rideStartMs + elapsedOffsetSeconds * 1000);
    const progress = i / (totalRideSamples - 1);
    const hasGps = i >= 25; // ~99.66% GPS coverage (7242 / 7267 = 99.656%)
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp,
      ...(hasGps
        ? {
            positionLat: degToSemicircles(48.8566 + progress * 0.12),
            positionLong: degToSemicircles(2.3522 + progress * 0.18),
          }
        : {}),
      distance: Math.round(progress * 22400 * 100) / 100,
      speed: 3.1,
      cadence: 78,
      altitude: 42 + Math.sin(progress * Math.PI * 4) * 35,
      heartRate: 142,
    });
  }
  assert.equal(rideStartMs + elapsedOffsetSeconds * 1000, rideEndMs);

  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date(coldStartBaseMs),
    timestamp: new Date(rideEndMs),
    totalElapsedTime: 2529042.8,
    totalTimerTime: 7231.0,
    totalDistance: 22400,
    totalAscent: 312,
    totalDescent: 308,
    totalCalories: 645,
    avgSpeed: 3.1,
    maxSpeed: 11.4,
    avgCadence: 78,
    avgHeartRate: 142,
    maxHeartRate: 171,
  });

  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "cycling",
    subSport: "road",
    firstLapIndex: 0,
    numLaps: 1,
    startTime: new Date(coldStartBaseMs),
    timestamp: new Date(rideEndMs),
    totalElapsedTime: 2529042.8,
    totalTimerTime: 7231.0,
    totalDistance: 22400,
    totalAscent: 312,
    totalDescent: 308,
    totalCalories: 645,
    avgSpeed: 3.1,
    maxSpeed: 11.4,
    avgCadence: 78,
    avgHeartRate: 142,
    maxHeartRate: 171,
  });

  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(rideEndMs),
    totalTimerTime: 7231.0,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  return Buffer.from(encoder.close());
}

test("1:1 iGPSPORT 8352 binary FIT: strips 4 cold-start 2016 records, repairs session/lap/metadata, preserves valid metrics, and round-trips", async () => {
  const buffer = buildIGpsport8352FitBuffer();

  // Confirm raw binary passes Garmin SDK with 0 format errors and 7,271 raw records
  const official = new Decoder(Stream.fromBuffer(buffer)).read();
  assert.deepEqual(official.errors, []);
  assert.equal(official.messages.recordMesgs.length, 7271);

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(buffer, {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });

    const activity = doc.facets.activity?.activities?.[0];
    assert.ok(activity);
    assert.equal(activity.laps?.length, 1);

    const lap = activity.laps![0];
    assert.equal(lap.records.length, 7267);
    assert.equal(
      lap.records[0].timestamp?.toISOString(),
      "2026-12-27T08:15:06.000Z"
    );
    assert.equal(
      lap.records.at(-1)?.timestamp?.toISOString(),
      "2026-12-27T11:04:13.000Z"
    );
    assert.equal(lap.records[0].index, 0);
    assert.equal(lap.records.at(-1)?.index, 7266);

    // Session & lap summaries re-anchored; valid totals preserved intact
    assert.equal(activity.startTime?.toISOString(), "2026-12-27T08:15:06.000Z");
    assert.equal(activity.timestamp?.toISOString(), "2026-12-27T11:04:13.000Z");
    assert.equal(activity.totalElapsedTime, 10147);
    assert.equal(activity.totalTimerTime, 7231);
    assert.equal(activity.totalDistance, 22400);
    assert.equal(activity.totalAscent, 312);
    assert.equal(activity.totalDescent, 308);
    assert.equal(activity.totalCalories, 645);

    assert.equal(lap.startTime?.toISOString(), "2026-12-27T08:15:06.000Z");
    assert.equal(lap.timestamp?.toISOString(), "2026-12-27T11:04:13.000Z");
    assert.equal(lap.totalElapsedTime, 10147);
    assert.equal(lap.totalTimerTime, 7231);
    assert.equal(lap.totalDistance, 22400);
    assert.equal(lap.totalAscent, 312);
    assert.equal(lap.totalDescent, 308);
    assert.equal(lap.totalCalories, 645);

    // Document metadata createdAt re-anchored too
    assert.equal(
      doc.metadata.createdAt?.toISOString(),
      "2026-12-27T08:15:06.000Z"
    );

    // Structured diagnostics & parity accounting
    const report = doc.diagnostics.timestampSanitization;
    assert.ok(report);
    assert.equal(report.enabled, true);
    assert.equal(report.modified, true);
    assert.equal(report.inputRecordCount, 7271);
    assert.equal(report.outputRecordCount, 7267);
    assert.equal(report.removedRecordCount, 4);
    assert.equal(
      report.outputRecordCount + report.removedRecordCount,
      doc.diagnostics.fit?.messageCounts.recordMesgs
    );
    assert.equal(report.outlierSegmentRemovedCount, 4);
    assert.equal(report.invalidTimestampRemovedCount, 0);
    assert.equal(report.clampedTimestampCount, 0);
    assert.equal(report.repairedSessionCount, 1);
    assert.equal(report.repairedLapCount, 1);
    assert.ok(report.repairs.some((r) => r.kind === "outlier_segment_removed"));
    assert.ok(report.repairs.some((r) => r.kind === "session_summary_repaired"));
    assert.ok(report.repairs.some((r) => r.kind === "lap_summary_repaired"));
    assert.ok(
      report.repairs.some((r) => r.kind === "metadata_created_at_repaired")
    );
    assert.ok(
      doc.diagnostics.warnings.some((w) => w.includes("removed 4 corrupt record"))
    );

    // Also surfaced on FileType.metadata for decodeActivity() callers
    assert.deepEqual(
      doc.facets.activity?.metadata?.timestampSanitization,
      report
    );

    // Clean re-encode to FIT passes Garmin integrity check with 7,267 clean records
    const reencoded = await trackSwap.encodeActivity(doc.facets.activity!, {
      format: "fit",
    });
    const redecoded = new Decoder(Stream.fromBuffer(reencoded));
    assert.equal(redecoded.checkIntegrity(), true);
    const redecodedMsgs = redecoded.read();
    assert.deepEqual(redecodedMsgs.errors, []);
    assert.equal(redecodedMsgs.messages.recordMesgs.length, 7267);
    assert.equal(
      redecodedMsgs.messages.sessionMesgs[0].startTime.toISOString(),
      "2026-12-27T08:15:06.000Z"
    );
    assert.equal(
      redecodedMsgs.messages.sessionMesgs[0].totalElapsedTime,
      10147
    );
  } finally {
    await trackSwap.dispose();
  }
});

test("sanitizeTimestamps: false preserves raw iGPSPORT 8352 records and summaries untouched", async () => {
  const buffer = buildIGpsport8352FitBuffer();
  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(buffer, {
      format: "fit",
      sanitizeTimestamps: false,
    });

    const activity = doc.facets.activity?.activities?.[0];
    assert.ok(activity);
    assert.equal(activity.laps?.[0]?.records.length, 7271);
    assert.equal(
      activity.laps?.[0]?.records[0]?.timestamp?.toISOString(),
      "2016-09-12T22:06:32.000Z"
    );
    assert.equal(activity.startTime?.toISOString(), "2016-09-12T22:06:32.000Z");
    assert.equal(activity.totalElapsedTime, 2529042.8);
    assert.equal(
      doc.metadata.createdAt?.toISOString(),
      "2016-09-12T22:06:32.000Z"
    );
    assert.equal(doc.diagnostics.timestampSanitization?.enabled, false);
    assert.equal(doc.diagnostics.timestampSanitization?.modified, false);
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 0);
    assert.equal(doc.facets.activity?.metadata?.timestampSanitization, undefined);
  } finally {
    await trackSwap.dispose();
  }
});

test("removes FIT epoch-0 (1989-12-31), 0xFFFFFFFF sentinel, null, NaN, and future (> referenceNow + 24h) timestamps", async () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "development",
    product: 1,
    timeCreated: new Date("1989-12-31T00:00:00.000Z"),
  });
  // Leading epoch 0 and 0xFFFFFFFF invalid uint32 sentinel
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: new Date("1989-12-31T00:00:00.000Z"),
    distance: 0,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: FIT_TIMESTAMP_INVALID_UINT32,
    distance: 0,
  });
  // 20 valid records
  for (let i = 0; i < 20; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(baseMs + i * 1000),
      distance: i * 5,
      heartRate: 130 + (i % 5),
    });
  }
  // Trailing 2038 jump (> referenceNow + 24h)
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: new Date("2038-01-19T03:14:07.000Z"),
    distance: 100,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date("1989-12-31T00:00:00.000Z"),
    timestamp: new Date("2038-01-19T03:14:07.000Z"),
    totalElapsedTime: 9999999,
    totalTimerTime: 19,
    totalDistance: 95,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "running",
    firstLapIndex: 0,
    numLaps: 1,
    startTime: new Date("1989-12-31T00:00:00.000Z"),
    timestamp: new Date("2038-01-19T03:14:07.000Z"),
    totalElapsedTime: 9999999,
    totalTimerTime: 19,
    totalDistance: 95,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(baseMs + 19_000),
    totalTimerTime: 19,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(Buffer.from(encoder.close()), {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const activity = doc.facets.activity?.activities?.[0];
    assert.ok(activity);
    assert.equal(activity.laps?.[0]?.records.length, 20);
    assert.equal(activity.startTime?.toISOString(), "2026-12-27T08:00:00.000Z");
    assert.equal(activity.timestamp?.toISOString(), "2026-12-27T08:00:19.000Z");
    assert.equal(activity.totalElapsedTime, 19);
    assert.equal(activity.totalTimerTime, 19);
    assert.equal(activity.totalDistance, 95);
    assert.equal(
      doc.metadata.createdAt?.toISOString(),
      "2026-12-27T08:00:00.000Z"
    );
    assert.equal(doc.diagnostics.timestampSanitization?.invalidTimestampRemovedCount, 3);
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 3);
  } finally {
    await trackSwap.dispose();
  }

  // Also test direct sanitizer with raw null, NaN, Invalid Date, and raw 0xFFFFFFFF
  const rawFile: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: new Date(Number.NaN),
        timestamp: new Date("2038-05-01T00:00:00.000Z"),
        totalElapsedTime: Number.NaN,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date("1989-12-31T00:00:00.000Z"),
            timestamp: new Date("2038-05-01T00:00:00.000Z"),
            totalElapsedTime: -50,
            lengths: [],
            records: [
              { index: 0, lapIndex: 0, timestamp: null as unknown as Date },
              { index: 1, lapIndex: 0, timestamp: new Date(Number.NaN) },
              {
                index: 2,
                lapIndex: 0,
                timestamp: FIT_TIMESTAMP_INVALID_UINT32 as unknown as Date,
              },
              { index: 3, lapIndex: 0, timestamp: new Date(baseMs) },
              { index: 4, lapIndex: 0, timestamp: new Date(baseMs + 10_000) },
              {
                index: 5,
                lapIndex: 0,
                timestamp: new Date("2038-05-01T00:00:00.000Z"),
              },
            ],
          },
        ],
      },
    ],
  };

  const { activity: sanitized, report } = sanitizeActivityTimestamps(rawFile, {
    referenceNow: REFERENCE_NOW,
  });
  assert.equal(report.invalidTimestampRemovedCount, 4);
  assert.equal(report.outputRecordCount, 2);
  assert.equal(
    sanitized.activities![0].startTime?.toISOString(),
    "2026-12-27T08:00:00.000Z"
  );
  assert.equal(
    sanitized.activities![0].timestamp?.toISOString(),
    "2026-12-27T08:00:10.000Z"
  );
  assert.equal(sanitized.activities![0].totalElapsedTime, 10);
});

test("removes trailing 1990 / 2038 and valid-year >24h jump outliers in multi-lap FIT and repairs edge laps", async () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "development",
    product: 1,
    timeCreated: new Date(baseMs),
  });
  // Lap 0: 08:00:00 .. 08:00:29 (30 records)
  for (let i = 0; i < 30; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(baseMs + i * 1000),
      distance: i * 10,
      heartRate: 140,
    });
  }
  // Lap 1: 08:00:30 .. 08:00:59 (30 records)
  for (let i = 30; i < 60; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(baseMs + i * 1000),
      distance: i * 10,
      heartRate: 150,
    });
  }
  // 2 trailing anomalous records: one at 1990-01-01, one jumping back 5 days to 2026-12-22
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: new Date("1990-01-01T00:00:00.000Z"),
    distance: 600,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: new Date("2026-12-22T08:00:00.000Z"),
    distance: 600,
  });

  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date(baseMs),
    timestamp: new Date(baseMs + 30_000),
    totalElapsedTime: 30,
    totalTimerTime: 30,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 1,
    event: "lap",
    eventType: "stop",
    startTime: new Date(baseMs + 30_000),
    timestamp: new Date("1990-01-01T00:00:00.000Z"),
    totalElapsedTime: 500000,
    totalTimerTime: 29,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "cycling",
    firstLapIndex: 0,
    numLaps: 2,
    startTime: new Date(baseMs),
    timestamp: new Date("1990-01-01T00:00:00.000Z"),
    totalElapsedTime: 500030,
    totalTimerTime: 59,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(baseMs + 59_000),
    totalTimerTime: 59,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(Buffer.from(encoder.close()), {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const act = doc.facets.activity!.activities![0];
    assert.equal(act.laps!.length, 2);
    assert.equal(act.laps![0].records.length, 30);
    assert.equal(act.laps![1].records.length, 30);
    // Lap 0 was clean; Lap 1 and Session were repaired
    assert.equal(act.laps![0].totalElapsedTime, 30);
    assert.equal(
      act.laps![1].timestamp?.toISOString(),
      "2026-12-27T08:00:59.000Z"
    );
    assert.equal(act.laps![1].totalElapsedTime, 29);
    assert.equal(act.laps![1].totalTimerTime, 29);
    assert.equal(act.timestamp?.toISOString(), "2026-12-27T08:00:59.000Z");
    assert.equal(act.totalElapsedTime, 59);
    assert.equal(act.totalTimerTime, 59);
    assert.equal(
      doc.diagnostics.timestampSanitization?.invalidTimestampRemovedCount,
      1
    );
    assert.equal(
      doc.diagnostics.timestampSanitization?.outlierSegmentRemovedCount,
      1
    );
  } finally {
    await trackSwap.dispose();
  }
});

test("handles mid-stream backward steps (dt < 0), forward spikes, and exact stale duplicates without losing unique sensor data", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const at = (s: number) => new Date(baseMs + s * 1000);

  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(0),
        timestamp: at(6),
        totalElapsedTime: 6,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(0),
            timestamp: at(6),
            totalElapsedTime: 6,
            lengths: [],
            records: [
              { index: 0, lapIndex: 0, timestamp: at(0), heartRate: 130, power: 200 },
              { index: 1, lapIndex: 0, timestamp: at(1), heartRate: 135, power: 210 },
              // Exact stale duplicate of record 0 stepping backward -> should be dropped
              { index: 2, lapIndex: 0, timestamp: at(0), heartRate: 130, power: 200 },
              { index: 3, lapIndex: 0, timestamp: at(2), heartRate: 140, power: 220 },
              // Backward step WITH distinct valid sensor readings -> clamped, NOT dropped!
              { index: 4, lapIndex: 0, timestamp: at(1), heartRate: 148, power: 265 },
              // Isolated forward spike (+50s) followed by normal t=5 -> interpolated to midpoint!
              { index: 5, lapIndex: 0, timestamp: at(50), heartRate: 150, power: 250 },
              { index: 6, lapIndex: 0, timestamp: at(6), heartRate: 152, power: 245 },
            ],
          },
        ],
      },
    ],
  };

  const snapshot = structuredClone(file);
  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });

  // Pure function: input not mutated
  assert.deepEqual(file, snapshot);

  const recs = activity.activities![0].laps![0].records;
  assert.equal(recs.length, 6);
  assert.equal(report.duplicateBackwardRemovedCount, 1);
  assert.equal(report.clampedTimestampCount, 2);

  // Strictly monotonic non-decreasing timestamps
  for (let i = 1; i < recs.length; i++) {
    assert.ok(
      recs[i].timestamp!.valueOf() >= recs[i - 1].timestamp!.valueOf(),
      `Record ${i} must be >= record ${i - 1}`
    );
  }

  // Unique sensor reading from backward step (HR=148, power=265) and forward spike (HR=150, power=250) preserved!
  assert.deepEqual(
    recs.map((r) => r.power),
    [200, 210, 220, 265, 250, 245]
  );
  assert.deepEqual(
    recs.map((r) => r.heartRate),
    [130, 135, 140, 148, 150, 152]
  );
  // Forward spike interpolated cleanly between t=2 and t=6 -> t=4
  assert.equal(recs[4].timestamp!.toISOString(), at(4).toISOString());
});

test("guardrail: 3-6 hour mid-ride lunch pause (<24h) loses 0 points and keeps summaries untouched", async () => {
  const baseMs = Date.parse("2026-12-27T07:00:00.000Z");
  const lunchPauseSeconds = 4 * 3600; // 4-hour lunch break
  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 1,
    timeCreated: new Date(baseMs),
  });

  // Morning leg: 07:00:00 .. 07:09:59 (600 points)
  for (let i = 0; i < 600; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(baseMs + i * 1000),
      distance: i * 5,
      speed: 5,
    });
  }
  // Afternoon leg after 4h pause: 11:10:00 .. 11:19:59 (600 points)
  const afternoonStartMs = baseMs + (600 + lunchPauseSeconds) * 1000;
  for (let i = 0; i < 600; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(afternoonStartMs + i * 1000),
      distance: 3000 + i * 5,
      speed: 5,
    });
  }
  const endMs = afternoonStartMs + 599_000;
  const elapsed = (endMs - baseMs) / 1000;

  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date(baseMs),
    timestamp: new Date(endMs),
    totalElapsedTime: elapsed,
    totalTimerTime: 1200,
    totalDistance: 6000,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "cycling",
    firstLapIndex: 0,
    numLaps: 1,
    startTime: new Date(baseMs),
    timestamp: new Date(endMs),
    totalElapsedTime: elapsed,
    totalTimerTime: 1200,
    totalDistance: 6000,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(endMs),
    totalTimerTime: 1200,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(Buffer.from(encoder.close()), {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const act = doc.facets.activity!.activities![0];
    assert.equal(act.laps![0].records.length, 1200);
    assert.equal(act.startTime?.toISOString(), new Date(baseMs).toISOString());
    assert.equal(act.timestamp?.toISOString(), new Date(endMs).toISOString());
    assert.equal(act.totalElapsedTime, elapsed);
    assert.equal(act.totalTimerTime, 1200);
    assert.equal(doc.diagnostics.timestampSanitization?.modified, false);
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 0);
    assert.deepEqual(doc.diagnostics.warnings, []);
  } finally {
    await trackSwap.dispose();
  }
});

test("guardrail: 36-hour continuous ultra-endurance race (no >24h gap) loses 0 points and keeps summaries untouched", () => {
  const startMs = Date.parse("2026-12-25T06:00:00.000Z");
  const totalSeconds = 36 * 3600; // 36 hours
  const stepSeconds = 60; // 1-minute samples -> 2,161 points
  const records = [];
  for (let s = 0; s <= totalSeconds; s += stepSeconds) {
    records.push({
      index: records.length,
      lapIndex: 0,
      timestamp: new Date(startMs + s * 1000),
      distance: s * 2.5,
      heartRate: 135,
    });
  }
  const endMs = startMs + totalSeconds * 1000;
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: new Date(startMs),
        timestamp: new Date(endMs),
        totalElapsedTime: totalSeconds,
        totalTimerTime: totalSeconds - 3600,
        totalDistance: totalSeconds * 2.5,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date(startMs),
            timestamp: new Date(endMs),
            totalElapsedTime: totalSeconds,
            totalTimerTime: totalSeconds - 3600,
            records,
            lengths: [],
          },
        ],
      },
    ],
  };

  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  assert.equal(activity, file); // Identical reference when unmodified
  assert.equal(report.modified, false);
  assert.equal(report.removedRecordCount, 0);
  assert.equal(report.outputRecordCount, records.length);
  assert.equal(activity.activities![0].totalElapsedTime, totalSeconds);
});

test("guardrail: evenly-matched multi-day segments (>24h gap, 50/50 split) are NOT blindly truncated", () => {
  const day1Ms = Date.parse("2026-12-24T08:00:00.000Z");
  const day3Ms = Date.parse("2026-12-26T08:00:00.000Z");
  const records = [];
  for (let i = 0; i < 500; i++) {
    records.push({
      index: records.length,
      lapIndex: 0,
      timestamp: new Date(day1Ms + i * 1000),
      distance: i * 5,
    });
  }
  for (let i = 0; i < 500; i++) {
    records.push({
      index: records.length,
      lapIndex: 0,
      timestamp: new Date(day3Ms + i * 1000),
      distance: 2500 + i * 5,
    });
  }
  const endMs = day3Ms + 499_000;
  const elapsed = (endMs - day1Ms) / 1000;
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: new Date(day1Ms),
        timestamp: new Date(endMs),
        totalElapsedTime: elapsed,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date(day1Ms),
            timestamp: new Date(endMs),
            totalElapsedTime: elapsed,
            records,
            lengths: [],
          },
        ],
      },
    ],
  };

  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  assert.equal(report.modified, false);
  assert.equal(report.removedRecordCount, 0);
  assert.equal(activity.activities![0].laps![0].records.length, 1000);
});

test("guardrail: timeless GPX remains completely compatible with zero regressions", async () => {
  const gpx = Buffer.from(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="trackswap-test" xmlns="http://www.topografix.com/GPX/1/1">',
      "<trk><name>Timeless Loop</name><trkseg>",
      '<trkpt lat="48.8566" lon="2.3522"><ele>35</ele></trkpt>',
      '<trkpt lat="48.8576" lon="2.3532"><ele>37</ele></trkpt>',
      '<trkpt lat="48.8586" lon="2.3542"><ele>39</ele></trkpt>',
      "</trkseg></trk></gpx>",
    ].join("")
  );

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(gpx, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const recs = doc.facets.activity?.activities?.[0]?.laps?.[0]?.records ?? [];
    assert.equal(recs.length, 3);
    assert.ok(recs.every((r) => r.timestamp === undefined));
    assert.equal(doc.diagnostics.timestampSanitization?.modified, false);
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 0);
  } finally {
    await trackSwap.dispose();
  }
});

test("sanitizes GPX and TCX activities with cold-start 2016 jumps, 1989/2038 points, and mid-stream backward steps", async () => {
  const rideStartMs = Date.parse("2026-12-27T08:15:06.000Z");
  const gpxPoints = [
    // 2 cold-start 2016 points + 1 epoch-0 point
    `<trkpt lat="48.8566" lon="2.3522"><ele>35</ele><time>1989-12-31T00:00:00Z</time></trkpt>`,
    `<trkpt lat="48.8566" lon="2.3522"><ele>35</ele><time>2016-09-12T22:06:32Z</time></trkpt>`,
    `<trkpt lat="48.8566" lon="2.3522"><ele>35</ele><time>2016-09-12T22:06:33Z</time></trkpt>`,
    // 20 valid ride points with one backward step at i=10
    ...Array.from({ length: 20 }, (_, i) => {
      const offsetSec = i === 10 ? 7 : i;
      const t = new Date(rideStartMs + offsetSec * 1000).toISOString();
      return `<trkpt lat="${(48.8566 + i * 0.0002).toFixed(6)}" lon="${(2.3522 + i * 0.0002).toFixed(6)}"><ele>${35 + i}</ele><time>${t}</time></trkpt>`;
    }),
    // 1 trailing 2038 point
    `<trkpt lat="48.8610" lon="2.3566"><ele>55</ele><time>2038-01-19T03:14:07Z</time></trkpt>`,
  ];
  const gpx = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Paris Ride</name><trkseg>${gpxPoints.join("")}</trkseg></trk></gpx>`
  );

  const tcxTrackpoints = [
    `<Trackpoint><Time>2016-09-12T22:06:32Z</Time><DistanceMeters>0</DistanceMeters></Trackpoint>`,
    `<Trackpoint><Time>2016-09-12T22:06:33Z</Time><DistanceMeters>0</DistanceMeters></Trackpoint>`,
    ...Array.from({ length: 20 }, (_, i) => {
      const t = new Date(rideStartMs + i * 1000).toISOString();
      return `<Trackpoint><Time>${t}</Time><DistanceMeters>${i * 10}</DistanceMeters><HeartRateBpm><Value>145</Value></HeartRateBpm></Trackpoint>`;
    }),
    `<Trackpoint><Time>2038-01-19T03:14:07Z</Time><DistanceMeters>190</DistanceMeters></Trackpoint>`,
  ];
  const tcx = Buffer.from(
    `<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"><Activities><Activity Sport="Biking"><Id>2016-09-12T22:06:32Z</Id><Lap StartTime="2016-09-12T22:06:32Z"><TotalTimeSeconds>19</TotalTimeSeconds><DistanceMeters>190</DistanceMeters><Calories>25</Calories><Track>${tcxTrackpoints.join("")}</Track></Lap></Activity></Activities></TrainingCenterDatabase>`
  );

  const trackSwap = new TrackSwap();
  try {
    // GPX verification
    const gpxDoc = await trackSwap.decode(gpx, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const gpxAct = gpxDoc.facets.activity!.activities![0];
    const gpxRecs = gpxAct.laps![0].records;
    assert.equal(gpxRecs.length, 20);
    assert.equal(gpxAct.startTime?.toISOString(), "2026-12-27T08:15:06.000Z");
    assert.equal(gpxAct.endTime?.toISOString(), "2026-12-27T08:15:25.000Z");
    assert.equal(gpxAct.totalElapsedTime, 19);
    assert.equal(
      gpxDoc.diagnostics.timestampSanitization?.invalidTimestampRemovedCount,
      2
    );
    assert.equal(
      gpxDoc.diagnostics.timestampSanitization?.outlierSegmentRemovedCount,
      2
    );
    assert.equal(
      gpxDoc.diagnostics.timestampSanitization?.clampedTimestampCount,
      1
    );
    for (let i = 1; i < gpxRecs.length; i++) {
      assert.ok(
        gpxRecs[i].timestamp!.valueOf() >= gpxRecs[i - 1].timestamp!.valueOf()
      );
    }

    // TCX verification
    const tcxDoc = await trackSwap.decode(tcx, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const tcxAct = tcxDoc.facets.activity!.activities![0];
    assert.equal(tcxAct.laps![0].records.length, 20);
    assert.equal(tcxAct.startTime?.toISOString(), "2026-12-27T08:15:06.000Z");
    assert.equal(tcxAct.endTime?.toISOString(), "2026-12-27T08:15:25.000Z");
    assert.equal(tcxAct.totalElapsedTime, 19);
    assert.equal(tcxAct.totalTimerTime, 19);
    assert.equal(tcxAct.totalDistance, 190);
    assert.equal(tcxAct.totalCalories, 25);
    assert.equal(
      tcxDoc.diagnostics.timestampSanitization?.invalidTimestampRemovedCount,
      1
    );
    assert.equal(
      tcxDoc.diagnostics.timestampSanitization?.outlierSegmentRemovedCount,
      2
    );

    // Transcode respects default sanitization and opt-out
    const sanitizedGpxOut = await trackSwap.transcode(tcx, {
      format: "gpx",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const sanitizedXml = sanitizedGpxOut.toString("utf8");
    assert.doesNotMatch(sanitizedXml, /2016-09-12/);
    assert.doesNotMatch(sanitizedXml, /2038-01-19/);
  } finally {
    await trackSwap.dispose();
  }
});

test("drops a bad-only emptied glitch lap while keeping valid laps and updating numLaps", () => {
  const coldStartMs = Date.parse("2016-09-12T22:06:32.000Z");
  const rideStartMs = Date.parse("2026-12-27T08:15:06.000Z");

  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        numLaps: 2,
        startTime: new Date(coldStartMs),
        timestamp: new Date(rideStartMs + 29_000),
        totalElapsedTime: 999999,
        totalTimerTime: 29,
        totalDistance: 300,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date(coldStartMs),
            timestamp: new Date(coldStartMs + 2000),
            totalElapsedTime: 2,
            lengths: [],
            records: [
              { index: 0, lapIndex: 0, timestamp: new Date(coldStartMs) },
              { index: 1, lapIndex: 0, timestamp: new Date(coldStartMs + 1000) },
              { index: 2, lapIndex: 0, timestamp: new Date(coldStartMs + 2000) },
            ],
          },
          {
            index: 1,
            messageIndex: 1,
            startTime: new Date(rideStartMs),
            timestamp: new Date(rideStartMs + 29_000),
            totalElapsedTime: 29,
            totalTimerTime: 29,
            totalDistance: 300,
            lengths: [],
            records: Array.from({ length: 30 }, (_, i) => ({
              index: i,
              lapIndex: 1,
              timestamp: new Date(rideStartMs + i * 1000),
              distance: i * 10,
            })),
          },
        ],
      },
    ],
  };

  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  const act = activity.activities![0];
  assert.equal(act.laps!.length, 1);
  assert.equal(act.numLaps, 1);
  assert.equal(act.laps![0].index, 0);
  assert.equal(act.laps![0].records.length, 30);
  assert.equal(act.laps![0].records[0].lapIndex, 0);
  assert.equal(act.startTime?.toISOString(), "2026-12-27T08:15:06.000Z");
  assert.equal(act.totalElapsedTime, 29);
  assert.equal(report.outlierSegmentRemovedCount, 3);
  assert.equal(report.repairedLapCount, 1);
  assert.equal(report.repairedSessionCount, 1);
});

test("uses injectable referenceNow deterministically for future-timestamp detection", () => {
  const recordTime = new Date("2026-12-27T08:00:00.000Z");
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: new Date("2026-12-26T08:00:00.000Z"),
        timestamp: recordTime,
        totalElapsedTime: 86400,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date("2026-12-26T08:00:00.000Z"),
            timestamp: recordTime,
            totalElapsedTime: 86400,
            lengths: [],
            records: [
              {
                index: 0,
                lapIndex: 0,
                timestamp: new Date("2026-12-26T08:00:00.000Z"),
              },
              {
                index: 1,
                lapIndex: 0,
                timestamp: new Date("2026-12-26T08:00:10.000Z"),
              },
              {
                index: 2,
                lapIndex: 0,
                timestamp: new Date("2026-12-28T09:00:00.000Z"), // > 24h after Dec 27 00:00Z, but valid on Dec 29
              },
            ],
          },
        ],
      },
    ],
  };

  // On 2026-12-27T00:00Z, Dec 28 09:00Z is +33h in the future -> invalid!
  const early = sanitizeActivityTimestamps(file, {
    referenceNow: new Date("2026-12-27T00:00:00.000Z"),
  });
  assert.equal(early.report.invalidTimestampRemovedCount, 1);
  assert.equal(early.report.outputRecordCount, 2);

  // On 2026-12-29T00:00Z, Dec 28 09:00Z is in the past -> NOT invalid!
  const later = sanitizeActivityTimestamps(file, {
    referenceNow: new Date("2026-12-29T00:00:00.000Z"),
  });
  assert.equal(later.report.invalidTimestampRemovedCount, 0);
});

test("preserves all 0.3.0 extended activity metrics (RPE, feel, device, recovery HR, temperature, trainingEffect) through timestamp sanitization", async () => {
  const coldStartMs = Date.parse("2016-09-12T22:06:32.000Z");
  const rideStartMs = Date.parse("2026-12-27T08:15:06.000Z");
  const rideEndMs = rideStartMs + 59_000;

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 4315, // fr965
    serialNumber: 987654321,
    timeCreated: new Date(coldStartMs),
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: new Date(rideStartMs),
    deviceIndex: "creator",
    manufacturer: "garmin",
    product: 4315,
    softwareVersion: 24.19,
    serialNumber: 987654321,
    sourceType: "local",
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: new Date(rideStartMs),
    deviceIndex: 1,
    sourceType: "antplus",
    deviceType: 120,
    manufacturer: "garmin",
    product: 4130,
    antDeviceNumber: 12345,
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: new Date(rideStartMs),
    deviceIndex: 2,
    sourceType: "antplus",
    deviceType: 11,
    manufacturer: "faveroElectronics",
    product: 12,
    antDeviceNumber: 54321,
  });
  // 3 cold-start 2016 records
  for (let i = 0; i < 3; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(coldStartMs + i * 1000),
      distance: 0,
      speed: 0,
    });
  }
  // 60 genuine records with temperature and heart rate
  for (let i = 0; i < 60; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(rideStartMs + i * 1000),
      distance: i * 10,
      speed: 10,
      heartRate: 150 + (i >= 55 ? 10 : 0),
      temperature: 14,
    });
  }
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: new Date(rideEndMs + 120_000),
    event: "recoveryHr",
    eventType: "marker",
    data: 128,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date(coldStartMs),
    timestamp: new Date(rideEndMs),
    totalElapsedTime: 999999,
    totalTimerTime: 59,
    totalDistance: 590,
    avgTemperature: 14,
    maxTemperature: 16,
    minTemperature: 12,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "cycling",
    subSport: "road",
    firstLapIndex: 0,
    numLaps: 1,
    startTime: new Date(coldStartMs),
    timestamp: new Date(rideEndMs),
    totalElapsedTime: 999999,
    totalTimerTime: 59,
    totalDistance: 590,
    workoutRpe: 70,
    workoutFeel: 75,
    avgTemperature: 14,
    maxTemperature: 16,
    minTemperature: 12,
    totalTrainingEffect: 3.4,
    totalAnaerobicTrainingEffect: 1.8,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(rideEndMs),
    totalTimerTime: 59,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(Buffer.from(encoder.close()), {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const act = doc.facets.activity!.activities![0];
    assert.equal(doc.diagnostics.timestampSanitization?.modified, true);
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 3);
    assert.equal(act.startTime?.toISOString(), "2026-12-27T08:15:06.000Z");
    assert.equal(act.totalElapsedTime, 59);
    assert.equal(act.laps![0].records.length, 60);

    // Verify all 0.3.0 normalized fields survived sanitization verbatim
    assert.equal(act.normalizedRpe, 7);
    assert.equal(act.normalizedFeel, "strong");
    assert.equal(act.deviceSummary?.manufacturer, "garmin");
    assert.equal(act.deviceSummary?.product, "fr965");
    assert.equal(act.deviceSummary?.heartRateSource, "chest_strap");
    assert.equal(act.deviceSummary?.hasPowerMeter, true);
    assert.equal(act.deviceSummary?.sensors.length, 2);
    assert.deepEqual(act.recoveryHeartRate, {
      bpm: 128,
      timestamp: new Date(rideEndMs + 120_000),
      dropBpm: 32,
    });
    assert.deepEqual(act.temperatureSummary, { avg: 14, max: 16, min: 12 });
    assert.deepEqual(act.trainingEffect, { aerobic: 3.4, anaerobic: 1.8 });
    assert.equal(act.laps![0].avgTemperature, 14);
    assert.equal(act.laps![0].maxTemperature, 16);
    assert.equal(act.laps![0].minTemperature, 12);
  } finally {
    await trackSwap.dispose();
  }
});

test("Pass 3b does not drop backward records when temperature or extended sensor fields differ", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const at = (s: number) => new Date(baseMs + s * 1000);

  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(0),
        timestamp: at(4),
        totalElapsedTime: 4,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(0),
            timestamp: at(4),
            totalElapsedTime: 4,
            lengths: [],
            records: [
              {
                index: 0,
                lapIndex: 0,
                timestamp: at(0),
                heartRate: 140,
                power: 220,
                temperature: 18,
                coreTemperature: 37.2,
              },
              {
                index: 1,
                lapIndex: 0,
                timestamp: at(1),
                heartRate: 142,
                power: 225,
                temperature: 18,
                coreTemperature: 37.2,
              },
              // Same HR/power/timestamp as record 0, but temperature changed (18 -> 19) -> MUST NOT be dropped!
              {
                index: 2,
                lapIndex: 0,
                timestamp: at(0),
                heartRate: 140,
                power: 220,
                temperature: 19,
                coreTemperature: 37.2,
              },
              // Same HR/power/temperature/timestamp as record 0, but coreTemperature changed (37.2 -> 37.5) -> MUST NOT be dropped!
              {
                index: 3,
                lapIndex: 0,
                timestamp: at(0),
                heartRate: 140,
                power: 220,
                temperature: 18,
                coreTemperature: 37.5,
              },
              // Truly identical stale duplicate of record 0 across ALL fields -> dropped!
              {
                index: 4,
                lapIndex: 0,
                timestamp: at(0),
                heartRate: 140,
                power: 220,
                temperature: 18,
                coreTemperature: 37.2,
              },
              {
                index: 5,
                lapIndex: 0,
                timestamp: at(4),
                heartRate: 145,
                power: 230,
                temperature: 19,
                coreTemperature: 37.5,
              },
            ],
          },
        ],
      },
    ],
  };

  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  const recs = activity.activities![0].laps![0].records;
  assert.equal(recs.length, 5);
  assert.equal(report.duplicateBackwardRemovedCount, 1);
  assert.equal(report.clampedTimestampCount, 2);
  assert.deepEqual(
    recs.map((r) => r.temperature),
    [18, 18, 19, 18, 19]
  );
  assert.deepEqual(
    recs.map((r) => r.coreTemperature),
    [37.2, 37.2, 37.2, 37.5, 37.5]
  );
});

test("regression P1: leading forward spike and mid-stream forward spike with nextMs <= anchorPrevMs do not lock subsequent records", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const at = (s: number) => new Date(baseMs + s * 1000);

  // Case A: Leading single-point forward spike t[0]=10:00:00, t[1..3600]=08:00:01..09:00:00
  const leadingRecords = [
    { index: 0, lapIndex: 0, timestamp: at(7200), heartRate: 130 },
    ...Array.from({ length: 3600 }, (_, i) => ({
      index: i + 1,
      lapIndex: 0,
      timestamp: at(i + 1),
      heartRate: 140,
    })),
  ];
  const leadingFile: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(7200),
        timestamp: at(3600),
        totalElapsedTime: 3600,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(7200),
            timestamp: at(3600),
            totalElapsedTime: 3600,
            lengths: [],
            records: leadingRecords,
          },
        ],
      },
    ],
  };
  const leadingRes = sanitizeActivityTimestamps(leadingFile, {
    referenceNow: REFERENCE_NOW,
  });
  const leadingOut = leadingRes.activity.activities![0].laps![0].records;
  assert.equal(leadingOut.length, 3601);
  assert.equal(leadingRes.report.clampedTimestampCount, 1);
  assert.equal(leadingOut[0].timestamp!.toISOString(), at(1).toISOString());
  assert.equal(leadingOut[1].timestamp!.toISOString(), at(1).toISOString());
  assert.equal(
    leadingOut.at(-1)!.timestamp!.toISOString(),
    at(3600).toISOString()
  );

  // Case B1 & B2: Mid-stream forward spike at i=50 (10:00:49) followed by
  // nextMs === anchorPrevMs (08:00:49) OR nextMs < anchorPrevMs (08:00:48)
  for (const nextOffset of [49, 48] as const) {
    const midRecords = Array.from({ length: 3601 }, (_, i) => {
      let offset = i;
      if (i === 50) offset = 7249; // 10:00:49 spike
      else if (i === 51) offset = nextOffset; // <= anchorPrev (49)
      return {
        index: i,
        lapIndex: 0,
        timestamp: at(offset),
        heartRate: 140 + (i % 5),
      };
    });
    const midFile: FileType = {
      metadata: { originType: "FIT", fileType: "fit" },
      activities: [
        {
          index: 0,
          startTime: at(0),
          timestamp: at(3600),
          totalElapsedTime: 3600,
          laps: [
            {
              index: 0,
              messageIndex: 0,
              startTime: at(0),
              timestamp: at(3600),
              totalElapsedTime: 3600,
              lengths: [],
              records: midRecords,
            },
          ],
        },
      ],
    };
    const midRes = sanitizeActivityTimestamps(midFile, {
      referenceNow: REFERENCE_NOW,
    });
    const midOut = midRes.activity.activities![0].laps![0].records;
    assert.equal(midOut.length, 3601);
    // Only i=50 (and i=51 when nextOffset=48) clamped; all 3,549 following points stay intact!
    assert.equal(
      midRes.report.clampedTimestampCount,
      nextOffset === 49 ? 1 : 2
    );
    assert.equal(midOut[50].timestamp!.toISOString(), at(49).toISOString());
    assert.equal(midOut[51].timestamp!.toISOString(), at(49).toISOString());
    assert.equal(midOut[52].timestamp!.toISOString(), at(52).toISOString());
    assert.equal(
      midOut.at(-1)!.timestamp!.toISOString(),
      at(3600).toISOString()
    );
    for (let i = 1; i < midOut.length; i++) {
      assert.ok(
        midOut[i].timestamp!.valueOf() >= midOut[i - 1].timestamp!.valueOf()
      );
    }
  }
});

test("regression P2-1: re-indexes summary-only laps contiguously after dropping an earlier glitch lap", () => {
  const coldStartMs = Date.parse("2016-09-12T22:06:32.000Z");
  const rideStartMs = Date.parse("2026-12-27T08:15:06.000Z");

  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        numLaps: 3,
        startTime: new Date(coldStartMs),
        timestamp: new Date(rideStartMs + 29_000),
        totalElapsedTime: 999999,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date(coldStartMs),
            timestamp: new Date(coldStartMs + 2000),
            totalElapsedTime: 2,
            lengths: [],
            records: [
              { index: 0, lapIndex: 0, timestamp: new Date(coldStartMs) },
              { index: 1, lapIndex: 0, timestamp: new Date(coldStartMs + 1000) },
              { index: 2, lapIndex: 0, timestamp: new Date(coldStartMs + 2000) },
            ],
          },
          {
            // Summary-only rest lap with 0 source records
            index: 1,
            messageIndex: 1,
            startTime: new Date(rideStartMs),
            timestamp: new Date(rideStartMs + 10_000),
            totalElapsedTime: 10,
            lengths: [],
            records: [],
          },
          {
            index: 2,
            messageIndex: 2,
            startTime: new Date(rideStartMs),
            timestamp: new Date(rideStartMs + 29_000),
            totalElapsedTime: 29,
            lengths: [],
            records: Array.from({ length: 30 }, (_, i) => ({
              index: i,
              lapIndex: 2,
              timestamp: new Date(rideStartMs + i * 1000),
              distance: i * 10,
            })),
          },
        ],
      },
    ],
  };

  const { activity } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  const act = activity.activities![0];
  assert.equal(act.laps!.length, 2);
  assert.equal(act.numLaps, 2);
  assert.deepEqual(
    act.laps!.map((lap) => lap.index),
    [0, 1]
  );
  assert.equal(act.laps![0].records.length, 0);
  assert.equal(act.laps![1].records.length, 30);
  assert.equal(act.laps![1].records[0].lapIndex, 1);
});

test("regression P2-2: repairs summary.timestamp < startTime when tail record was clamped backward without dropping records", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const at = (s: number) => new Date(baseMs + s * 1000);

  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(0),
        timestamp: at(-3600), // Polluted by backward last record (07:00:00 < 08:00:00)
        totalElapsedTime: -3600,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(0),
            timestamp: at(-3600),
            totalElapsedTime: -3600,
            lengths: [],
            records: [
              { index: 0, lapIndex: 0, timestamp: at(0), heartRate: 130 },
              { index: 1, lapIndex: 0, timestamp: at(1800), heartRate: 145 },
              { index: 2, lapIndex: 0, timestamp: at(3600), heartRate: 155 },
              // Tail record stepped backward to 07:00:00 with distinct HR -> clamped to 09:00:00, not dropped
              { index: 3, lapIndex: 0, timestamp: at(-3600), heartRate: 158 },
            ],
          },
        ],
      },
    ],
  };

  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  const act = activity.activities![0];
  const lap = act.laps![0];
  assert.equal(report.removedRecordCount, 0);
  assert.equal(report.clampedTimestampCount, 1);
  assert.equal(act.startTime?.toISOString(), at(0).toISOString());
  assert.equal(act.timestamp?.toISOString(), at(3600).toISOString());
  assert.equal(act.totalElapsedTime, 3600);
  assert.equal(lap.timestamp?.toISOString(), at(3600).toISOString());
  assert.equal(lap.totalElapsedTime, 3600);
});

test("regression P2-3: recomputes 0.3.0 recoveryHeartRate.dropBpm after stripping trailing 2038 outlier with no HR", async () => {
  const rideStartMs = Date.parse("2026-12-27T08:15:06.000Z");
  const rideEndMs = rideStartMs + 59_000;

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 4315,
    timeCreated: new Date(rideStartMs),
  });
  for (let i = 0; i < 60; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(rideStartMs + i * 1000),
      distance: i * 10,
      heartRate: i >= 55 ? 160 : 145,
    });
  }
  // Trailing corrupt 2038 record with NO heartRate (breaks pre-sanitization 60s lookback)
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: new Date("2038-01-19T03:14:07.000Z"),
    distance: 590,
  });
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: new Date(rideEndMs + 120_000),
    event: "recoveryHr",
    eventType: "marker",
    data: 128,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date(rideStartMs),
    timestamp: new Date("2038-01-19T03:14:07.000Z"),
    totalElapsedTime: 9999999,
    totalTimerTime: 59,
    totalDistance: 590,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "cycling",
    firstLapIndex: 0,
    numLaps: 1,
    startTime: new Date(rideStartMs),
    timestamp: new Date("2038-01-19T03:14:07.000Z"),
    totalElapsedTime: 9999999,
    totalTimerTime: 59,
    totalDistance: 590,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(rideEndMs),
    totalTimerTime: 59,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(Buffer.from(encoder.close()), {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const act = doc.facets.activity!.activities![0];
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 1);
    assert.equal(act.timestamp?.toISOString(), new Date(rideEndMs).toISOString());
    assert.equal(act.totalElapsedTime, 59);
    assert.deepEqual(act.recoveryHeartRate, {
      bpm: 128,
      timestamp: new Date(rideEndMs + 120_000),
      dropBpm: 32,
    });
  } finally {
    await trackSwap.dispose();
  }
});

test("regression Round-2 P1 (B1a & R2-2): trailing backward/duplicate records after valid final t=99 do not clamp t=99 or break Pass 3b dedup", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const at = (s: number) => new Date(baseMs + s * 1000);

  const makeNormalRecords = () =>
    Array.from({ length: 100 }, (_, i) => ({
      index: i,
      lapIndex: 0,
      timestamp: at(i),
      heartRate: 130 + (i % 20),
      power: 200 + i,
    }));

  // B1a: [0..99, 98 exact dup, 97 distinct sensor]
  const baseB1a = makeNormalRecords();
  const b1aRecords = [
    ...baseB1a,
    { ...baseB1a[98], index: 100 }, // exact stale duplicate of t=98
    {
      index: 101,
      lapIndex: 0,
      timestamp: at(97),
      heartRate: 175,
      power: 350, // distinct sensor reading -> clamp to t=99, keep!
    },
  ];
  const b1aFile: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(0),
        timestamp: at(99),
        totalElapsedTime: 99,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(0),
            timestamp: at(99),
            totalElapsedTime: 99,
            lengths: [],
            records: b1aRecords,
          },
        ],
      },
    ],
  };
  const b1aRes = sanitizeActivityTimestamps(b1aFile, {
    referenceNow: REFERENCE_NOW,
  });
  const b1aOut = b1aRes.activity.activities![0].laps![0].records;
  assert.equal(b1aRes.report.duplicateBackwardRemovedCount, 1);
  assert.equal(b1aRes.report.clampedTimestampCount, 1);
  assert.equal(b1aOut.length, 101);
  assert.equal(b1aOut[99].timestamp!.toISOString(), at(99).toISOString());
  assert.equal(b1aOut[100].timestamp!.toISOString(), at(99).toISOString());
  assert.equal(b1aOut[100].power, 350);

  // R2-2: [0..99, 98 exact dup, 98 exact dup]
  const baseR22 = makeNormalRecords();
  const r22Records = [
    ...baseR22,
    { ...baseR22[98], index: 100 },
    { ...baseR22[98], index: 101 },
  ];
  const r22File: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(0),
        timestamp: at(99),
        totalElapsedTime: 99,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(0),
            timestamp: at(99),
            totalElapsedTime: 99,
            lengths: [],
            records: r22Records,
          },
        ],
      },
    ],
  };
  const r22Res = sanitizeActivityTimestamps(r22File, {
    referenceNow: REFERENCE_NOW,
  });
  const r22Out = r22Res.activity.activities![0].laps![0].records;
  assert.equal(r22Res.report.duplicateBackwardRemovedCount, 2);
  assert.equal(r22Res.report.clampedTimestampCount, 0);
  assert.equal(r22Out.length, 100);
  assert.equal(r22Out[99].timestamp!.toISOString(), at(99).toISOString());
});

test("regression Round-2 P2 (R2-7): leading forward spike < cleanEndMs clamped at i=0 repairs summary.startTime and totalElapsedTime", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const at = (s: number) => new Date(baseMs + s * 1000);

  // t[0] = 08:30:00 (spiked ahead by 30m, still < cleanEndMs 09:00:00!)
  // t[1..3600] = 08:00:01..09:00:00
  const records = [
    { index: 0, lapIndex: 0, timestamp: at(1800), heartRate: 130 },
    ...Array.from({ length: 3600 }, (_, i) => ({
      index: i + 1,
      lapIndex: 0,
      timestamp: at(i + 1),
      heartRate: 140,
    })),
  ];
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        startTime: at(1800), // 08:30:00 (polluted by t[0])
        timestamp: at(3600), // 09:00:00
        totalElapsedTime: 1800,
        totalTimerTime: 3599,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: at(1800),
            timestamp: at(3600),
            totalElapsedTime: 1800,
            totalTimerTime: 3599,
            lengths: [],
            records,
          },
        ],
      },
    ],
  };

  const { activity, report } = sanitizeActivityTimestamps(file, {
    referenceNow: REFERENCE_NOW,
  });
  const act = activity.activities![0];
  const lap = act.laps![0];
  assert.equal(report.clampedTimestampCount, 1);
  assert.equal(report.repairedSessionCount, 1);
  assert.equal(report.repairedLapCount, 1);
  assert.equal(act.startTime?.toISOString(), at(1).toISOString());
  assert.equal(act.timestamp?.toISOString(), at(3600).toISOString());
  assert.equal(act.totalElapsedTime, 3599);
  assert.equal(act.totalTimerTime, 3599);
  assert.equal(lap.startTime?.toISOString(), at(1).toISOString());
  assert.equal(lap.timestamp?.toISOString(), at(3600).toISOString());
  assert.equal(lap.totalElapsedTime, 3599);
});
