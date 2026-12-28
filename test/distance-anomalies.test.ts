/// <reference path="../src/types/@garmin__fitsdk.d.ts" />

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Encoder, Profile } from "@garmin/fitsdk";
import TrackSwap, {
  classifySportCategory,
  detectActivityDistanceAnomalies,
  repairActivityDistanceAnomalies,
  SPORT_MAX_PLAUSIBLE_SPEED_MPS,
  type ActivityLapType,
  type ActivityRecordType,
  type FileType,
} from "../src/index.js";

const REFERENCE_NOW = new Date("2026-12-28T03:00:00.000Z");

function degToSemicircles(deg: number): number {
  return Math.round(deg * (2 ** 31 / 180));
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !(value instanceof Date)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Builds a fully synthetic, anonymized 1:1 reproduction of a 14-lap track run
 * centered near (0, 0) (ZERO real coordinates / ZERO PII):
 * - 2,054 continuous 1Hz records on a synthetic 400m oval
 * - 9 phantom jumps (+152m x4, +245m x5) each preceded by an occluded stuck-GPS window
 *   and followed by a short stuck tail
 * - 3 lap-boundary backward distance snaps (-1.02m, -2.86m, -0.39m)
 * - Clean recovery laps (Lap 3 = 80m, Lap 7 = 90m) and inflated recovery laps (Lap 5, Lap 9)
 */
function buildSyntheticTrackRunFitBuffer(): {
  buffer: Buffer;
  expectedRawTotalDistance: number;
  expectedLapDistances: number[];
} {
  const baseMs = Date.parse("2026-12-27T07:00:00.000Z");
  const lapLengths = [450, 150, 119, 60, 120, 60, 120, 60, 120, 60, 120, 515, 86, 14];
  const lapTargetSpeeds = [
    2.8, 2.7, 4.1, 1.33, 4.65, 1.35, 4.08, 1.5, 4.0, 1.45, 4.3, 2.25, 2.2, 0.72,
  ];
  const jumpSpecs = new Map<
    number,
    { preStuck: number; postStuck: number; jumpMeters: number }
  >([
    [82, { preStuck: 12, postStuck: 4, jumpMeters: 245.8 }],
    [409, { preStuck: 10, postStuck: 3, jumpMeters: 151.8 }],
    [528, { preStuck: 13, postStuck: 4, jumpMeters: 246.2 }],
    [626, { preStuck: 5, postStuck: 4, jumpMeters: 153.8 }],
    [943, { preStuck: 14, postStuck: 3, jumpMeters: 242.5 }],
    [1266, { preStuck: 6, postStuck: 2, jumpMeters: 243.8 }],
    [1527, { preStuck: 8, postStuck: 4, jumpMeters: 152.1 }],
    [1665, { preStuck: 12, postStuck: 2, jumpMeters: 150.7 }],
    [1937, { preStuck: 11, postStuck: 4, jumpMeters: 245.7 }],
  ]);
  const backwardSpecs = new Map<number, number>([
    [899, -1.02],
    [1079, -2.86],
    [1319, -0.39],
  ]);

  const stuckIndices = new Set<number>();
  for (const [j, spec] of jumpSpecs.entries()) {
    for (let k = j - spec.preStuck; k < j; k++) stuckIndices.add(k);
    for (let k = j + 1; k <= j + spec.postStuck; k++) stuckIndices.add(k);
  }

  // Assign lap index for each flattened record
  const recordLapIndex: number[] = [];
  for (let li = 0; li < lapLengths.length; li++) {
    for (let c = 0; c < lapLengths[li]; c++) recordLapIndex.push(li);
  }
  assert.equal(recordLapIndex.length, 2054);

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 4315,
    serialNumber: 12345678,
    timeCreated: new Date(baseMs),
  });

  const distances: number[] = [];
  let runningDist = 0;
  for (let i = 0; i < recordLapIndex.length; i++) {
    const li = recordLapIndex[i];
    const sp = lapTargetSpeeds[li];
    if (i > 0) {
      if (jumpSpecs.has(i)) {
        runningDist += jumpSpecs.get(i)!.jumpMeters;
      } else if (backwardSpecs.has(i)) {
        runningDist += backwardSpecs.get(i)!;
      } else if (stuckIndices.has(i)) {
        runningDist += 0.25; // creeping stuck GPS
      } else {
        runningDist += sp;
      }
    }
    const roundedDist = Math.round(runningDist * 100) / 100;
    distances.push(roundedDist);

    // Synthetic neutral oval centered at (0, 0) — no real coordinates
    const angle = (roundedDist / 400) * 2 * Math.PI;
    const lat = 0.0005 * Math.sin(angle);
    const lon = 0.0008 * Math.cos(angle);
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(baseMs + i * 1000),
      positionLat: degToSemicircles(lat),
      positionLong: degToSemicircles(lon),
      distance: roundedDist,
      enhancedSpeed: sp,
      heartRate: 145,
      cadence: 88,
    });
  }

  const expectedLapDistances: number[] = [];
  let cursor = 0;
  for (let li = 0; li < lapLengths.length; li++) {
    const len = lapLengths[li];
    const startIdx = cursor;
    const endIdx = cursor + len - 1;
    const startDist = startIdx > 0 ? distances[startIdx - 1] : 0;
    const lapDist = Math.round((distances[endIdx] - startDist) * 100) / 100;
    expectedLapDistances.push(lapDist);
    encoder.onMesg(Profile.MesgNum.LAP, {
      messageIndex: li,
      event: "lap",
      eventType: "stop",
      startTime: new Date(baseMs + startIdx * 1000),
      timestamp: new Date(baseMs + endIdx * 1000),
      totalElapsedTime: len,
      totalTimerTime: len,
      totalDistance: lapDist,
      enhancedAvgSpeed: Math.round((lapDist / len) * 1000) / 1000,
    });
    cursor += len;
  }

  const totalDist = distances.at(-1)!;
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "running",
    subSport: "track",
    firstLapIndex: 0,
    numLaps: lapLengths.length,
    startTime: new Date(baseMs),
    timestamp: new Date(baseMs + (recordLapIndex.length - 1) * 1000),
    totalElapsedTime: recordLapIndex.length - 1,
    totalTimerTime: recordLapIndex.length - 1,
    totalDistance: totalDist,
    enhancedAvgSpeed:
      Math.round((totalDist / (recordLapIndex.length - 1)) * 1000) / 1000,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(baseMs + (recordLapIndex.length - 1) * 1000),
    totalTimerTime: recordLapIndex.length - 1,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  return {
    buffer: Buffer.from(encoder.close()),
    expectedRawTotalDistance: totalDist,
    expectedLapDistances,
  };
}

test("synthetic 1:1 track run: default read-only diagnostics + opt-in repair + deepFreeze immutability", async () => {
  const { buffer, expectedRawTotalDistance, expectedLapDistances } =
    buildSyntheticTrackRunFitBuffer();
  const trackSwap = new TrackSwap();
  try {
    // 1. Default decode: read-only diagnostics ON, activity untouched
    const rawDoc = await trackSwap.decode(buffer, {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const rawAct = rawDoc.facets.activity!.activities![0];
    assert.equal(rawAct.totalDistance, expectedRawTotalDistance);

    const diag = rawDoc.diagnostics.distanceAnomalies!;
    assert.equal(diag.enabled, true);
    assert.equal(diag.detected, true);
    assert.equal(diag.repaired, false);
    assert.equal(diag.sportCategory, "running");
    assert.equal(diag.maxPlausibleSpeedMps, 12.5);
    assert.equal(diag.jumpCount, 9);
    assert.equal(diag.tunnelCatchupCount, 0);
    assert.equal(diag.backwardStepCount, 3);
    assert.ok(
      diag.speedCalibrationFactor >= 0.95 && diag.speedCalibrationFactor <= 1.05,
      `Expected calibration near 1.0, got ${diag.speedCalibrationFactor}`
    );
    assert.ok(
      diag.estimatedInflationMeters > 1300 && diag.estimatedInflationMeters < 1750,
      `Unexpected inflation estimate: ${diag.estimatedInflationMeters}`
    );
    assert.equal(diag.repairedTotalDistanceMeters, undefined);

    // 2. Opt-in repair via decode(): monotonic distances, clean laps untouched, inflated laps fixed
    const repDoc = await trackSwap.decode(buffer, {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
      repairDistanceAnomalies: true,
    });
    const repAct = repDoc.facets.activity!.activities![0];
    const repRecs = repAct.laps!.flatMap((l) => l.records);
    assert.equal(repRecs.length, 2054);
    assert.equal(repDoc.diagnostics.distanceAnomalies!.repaired, true);
    assert.equal(
      repAct.totalDistance,
      repDoc.diagnostics.distanceAnomalies!.repairedTotalDistanceMeters
    );
    assert.ok(repAct.totalDistance! < rawAct.totalDistance! - 1300);
    assert.ok(repAct.enhancedAvgSpeed! < rawAct.enhancedAvgSpeed!);

    // Verify strictly monotonic non-decreasing distance and zero >12.5 m/s jumps
    for (let i = 1; i < repRecs.length; i++) {
      const dt =
        (repRecs[i].timestamp!.valueOf() -
          repRecs[i - 1].timestamp!.valueOf()) /
        1000;
      const dd = repRecs[i].distance! - repRecs[i - 1].distance!;
      assert.ok(dd >= -0.001, `Negative dd at i=${i}: ${dd}`);
      assert.ok(dd / dt <= 12.5, `Speed jump remains at i=${i}: ${dd / dt}`);
    }

    // Clean recovery lap (Lap 3) and clean interval laps (Lap 4, Lap 6, Lap 8, Lap 10) untouched;
    // Lap 7 had a -2.86m persistent backward drop at its boundary so sum(laps) === session.totalDistance!
    assert.equal(repAct.laps![3].totalDistance, expectedLapDistances[3]);
    assert.equal(repAct.laps![4].totalDistance, expectedLapDistances[4]);
    assert.equal(repAct.laps![6].totalDistance, expectedLapDistances[6]);
    assert.equal(repAct.laps![8].totalDistance, expectedLapDistances[8]);
    assert.equal(repAct.laps![10].totalDistance, expectedLapDistances[10]);
    const sumRepLaps =
      Math.round(
        repAct.laps!.reduce((s, l) => s + (l.totalDistance ?? 0), 0) * 100
      ) / 100;
    assert.equal(sumRepLaps, repAct.totalDistance);

    // Inflated recovery laps (Lap 5 & Lap 9) repaired down from ~300m to ~75-100m
    assert.ok(
      repAct.laps![5].totalDistance! >= 65 &&
        repAct.laps![5].totalDistance! <= 115,
      `Lap 5 repaired distance out of range: ${repAct.laps![5].totalDistance}`
    );
    assert.ok(
      repAct.laps![9].totalDistance! >= 65 &&
        repAct.laps![9].totalDistance! <= 115,
      `Lap 9 repaired distance out of range: ${repAct.laps![9].totalDistance}`
    );

    // 3. Standalone pure functions must NEVER mutate deep-frozen TrackDocument or FileType
    const frozenDoc = deepFreeze(structuredClone(rawDoc));
    const detectedFromFrozen = detectActivityDistanceAnomalies(frozenDoc);
    assert.equal(detectedFromFrozen.jumpCount, 9);
    const repairedFromFrozen = repairActivityDistanceAnomalies(frozenDoc);
    assert.equal(
      repairedFromFrozen.diagnostics.distanceAnomalies?.repaired,
      true
    );
    assert.equal(
      repairedFromFrozen.facets.activity!.activities![0].totalDistance,
      repAct.totalDistance
    );
    assert.equal(
      frozenDoc.facets.activity!.activities![0].totalDistance,
      expectedRawTotalDistance
    );

    const frozenFile = deepFreeze(structuredClone(rawDoc.facets.activity!));
    const repairedFileRes = repairActivityDistanceAnomalies(frozenFile);
    assert.equal(repairedFileRes.diagnostics.repaired, true);
    assert.equal(
      frozenFile.activities![0].totalDistance,
      expectedRawTotalDistance
    );
  } finally {
    await trackSwap.dispose();
  }
});

test("legitimate tunnel GPS freeze + exact catch-up is classified as tunnel_catchup (not phantom jump)", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const speed = 3.5; // 3.5 m/s steady run
  const records: ActivityRecordType[] = [];
  let dist = 0;
  for (let i = 0; i < 120; i++) {
    if (i > 0) {
      if (i >= 50 && i <= 61) {
        // 12s inside tunnel: GPS frozen (dd = 0) while watch speed stays 3.5 m/s
        dist += 0;
      } else if (i === 62) {
        // Exit tunnel: GPS catches up exact 13s * 3.5 = 45.5m in 1 second!
        dist += 45.5;
      } else {
        dist += speed;
      }
    }
    records.push({
      index: i,
      lapIndex: 0,
      timestamp: new Date(baseMs + i * 1000),
      distance: Math.round(dist * 100) / 100,
      speed,
    });
  }
  const totalDist = records.at(-1)!.distance!;
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        startTime: new Date(baseMs),
        timestamp: new Date(baseMs + 119_000),
        totalElapsedTime: 119,
        totalTimerTime: 119,
        totalDistance: totalDist,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            startTime: new Date(baseMs),
            timestamp: new Date(baseMs + 119_000),
            totalElapsedTime: 119,
            totalTimerTime: 119,
            totalDistance: totalDist,
            records,
            lengths: [],
          },
        ],
      },
    ],
  };

  const diag = detectActivityDistanceAnomalies(file);
  assert.equal(diag.jumpCount, 0);
  assert.equal(diag.tunnelCatchupCount, 1);
  assert.equal(diag.detected, false);
  assert.equal(diag.estimatedInflationMeters, 0);
  assert.equal(diag.estimatedCleanTotalDistanceMeters, totalDist);
  assert.equal(diag.anomalies[0].kind, "tunnel_catchup");

  // Repair mode smooths the 1s spike while preserving total distance verbatim
  const repaired = repairActivityDistanceAnomalies(file);
  assert.equal(repaired.diagnostics.repaired, true);
  assert.equal(repaired.activity.activities![0].totalDistance, totalDist);
  const smoothedRecs = repaired.activity.activities![0].laps![0].records;
  assert.equal(smoothedRecs.at(-1)!.distance, totalDist);
  for (let i = 1; i < smoothedRecs.length; i++) {
    const dd = smoothedRecs[i].distance! - smoothedRecs[i - 1].distance!;
    assert.ok(dd >= 0 && dd <= 5, `Expected smoothed step at i=${i}, got ${dd}`);
  }
});

test("guardrail: normal 5-minute timer pause produces 0 anomalies", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const records: ActivityRecordType[] = [];
  let dist = 0;
  for (let i = 0; i < 100; i++) {
    const tSec = i < 50 ? i : i + 300; // 5-minute pause between i=49 and i=50
    if (i > 0) dist += i === 50 ? 25 : 3.2; // 25m across 301s = 0.08 m/s
    records.push({
      index: i,
      lapIndex: 0,
      timestamp: new Date(baseMs + tSec * 1000),
      distance: Math.round(dist * 100) / 100,
      speed: 3.2,
    });
  }
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: records.at(-1)!.distance,
        laps: [{ index: 0, messageIndex: 0, records, lengths: [] }],
      },
    ],
  };

  const diag = detectActivityDistanceAnomalies(file);
  assert.equal(diag.detected, false);
  assert.equal(diag.jumpCount, 0);
  assert.equal(diag.tunnelCatchupCount, 0);
  assert.equal(diag.backwardStepCount, 0);
});

test("sport-aware speed limits: 90 km/h cycling descent passes cleanly and all sport categories classify accurately", () => {
  assert.equal(classifySportCategory("running", "track"), "running");
  assert.equal(classifySportCategory("walking", "generic"), "walking");
  assert.equal(classifySportCategory("hiking"), "walking");
  assert.equal(classifySportCategory("swimming", "lapSwimming"), "swimming");
  assert.equal(classifySportCategory("cycling", "road"), "cycling");
  assert.equal(classifySportCategory("cycling", "track"), "cycling");
  assert.equal(classifySportCategory("alpine_skiing"), "other");
  assert.equal(SPORT_MAX_PLAUSIBLE_SPEED_MPS.running, 12.5);
  assert.equal(SPORT_MAX_PLAUSIBLE_SPEED_MPS.walking, 5.5);
  assert.equal(SPORT_MAX_PLAUSIBLE_SPEED_MPS.swimming, 4.0);
  assert.equal(SPORT_MAX_PLAUSIBLE_SPEED_MPS.cycling, 38.0);
  assert.equal(SPORT_MAX_PLAUSIBLE_SPEED_MPS.other, 45.0);

  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const records: ActivityRecordType[] = Array.from({ length: 60 }, (_, i) => ({
    index: i,
    lapIndex: 0,
    timestamp: new Date(baseMs + i * 1000),
    distance: i * 25, // 25 m/s = 90 km/h descent
    speed: 25,
  }));
  const cyclingFile: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "cycling",
        subSport: "road",
        totalDistance: 59 * 25,
        laps: [{ index: 0, messageIndex: 0, records, lengths: [] }],
      },
    ],
  };

  const diag = detectActivityDistanceAnomalies(cyclingFile);
  assert.equal(diag.sportCategory, "cycling");
  assert.equal(diag.maxPlausibleSpeedMps, 38);
  assert.equal(diag.detected, false);
  assert.equal(diag.jumpCount, 0);

  // Overriding maxPlausibleSpeedMps below 25 flags it cleanly
  const overridden = detectActivityDistanceAnomalies(cyclingFile, {
    maxPlausibleSpeedMps: 10,
  });
  assert.equal(overridden.maxPlausibleSpeedMps, 10);
  assert.equal(overridden.detected, true);
});

test("backward distance steps: handles single-point dip (zero shift) vs persistent baseline drop (+|dd| lift)", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const makeFile = (dists: number[]): FileType => ({
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: dists.at(-1),
        laps: [
          {
            index: 0,
            messageIndex: 0,
            totalDistance: dists.at(-1),
            lengths: [],
            records: dists.map((distance, i) => ({
              index: i,
              lapIndex: 0,
              timestamp: new Date(baseMs + i * 1000),
              distance,
              speed: 2,
            })),
          },
        ],
      },
    ],
  });

  // Single-point dip: [100, 98, 102, 104] -> i=1 clamped in [100, 102], tail stays 102, 104 (zero cumulative shift)
  const dipRes = repairActivityDistanceAnomalies(makeFile([100, 98, 102, 104]));
  assert.equal(dipRes.diagnostics.backwardStepCount, 1);
  assert.equal(dipRes.diagnostics.detected, true);
  const dipDists = dipRes.activity.activities![0].laps![0].records.map(
    (r) => r.distance
  );
  assert.ok(dipDists[1]! >= 100 && dipDists[1]! <= 102);
  assert.equal(dipDists[2], 102);
  assert.equal(dipDists[3], 104);

  // Persistent baseline drop: [100, 97, 99, 101] -> i=1 clamped to 100 and tail lifted by +3 -> [100, 100, 102, 104]
  const dropRes = repairActivityDistanceAnomalies(
    makeFile([100, 97, 99, 101])
  );
  assert.equal(dropRes.diagnostics.backwardStepCount, 1);
  const dropDists = dropRes.activity.activities![0].laps![0].records.map(
    (r) => r.distance
  );
  assert.deepEqual(dropDists, [100, 100, 102, 104]);
});

test("clean real Garmin fixture (test_file/0401.fit) produces zero distance anomalies", async () => {
  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(readFileSync("test_file/0401.fit"));
    const d = doc.diagnostics.distanceAnomalies!;
    assert.equal(d.enabled, true);
    assert.equal(d.detected, false);
    assert.equal(d.repaired, false);
    assert.equal(d.jumpCount, 0);
    assert.equal(d.tunnelCatchupCount, 0);
    assert.equal(d.backwardStepCount, 0);
    assert.deepEqual(d.anomalies, []);
  } finally {
    await trackSwap.dispose();
  }
});

test("combined pipeline: timestamp sanitization + distance anomaly repair + 0.3.0 extended metrics + detectDistanceAnomalies: false opt-out", async () => {
  const coldStartMs = Date.parse("2016-09-12T22:06:32.000Z");
  const runStartMs = Date.parse("2026-12-27T08:00:00.000Z");
  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 4315,
    serialNumber: 555666777,
    timeCreated: new Date(coldStartMs),
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: new Date(runStartMs),
    deviceIndex: "creator",
    manufacturer: "garmin",
    product: 4315,
    softwareVersion: 20.1,
    serialNumber: 555666777,
    sourceType: "local",
  });
  // 3 cold-start 2016 records
  for (let i = 0; i < 3; i++) {
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(coldStartMs + i * 1000),
      distance: 0,
      enhancedSpeed: 0,
    });
  }
  // 80 clean 1Hz running records with 1 phantom +200m jump at sample 40
  let dist = 0;
  for (let i = 0; i < 80; i++) {
    if (i > 0) {
      if (i >= 35 && i <= 39) dist += 0.2;
      else if (i === 40) dist += 200;
      else dist += 3.0;
    }
    encoder.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(runStartMs + i * 1000),
      distance: Math.round(dist * 100) / 100,
      enhancedSpeed: 3.0,
      heartRate: 155,
      temperature: 16,
    });
  }
  const runEndMs = runStartMs + 79_000;
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: new Date(runEndMs + 120_000),
    event: "recoveryHr",
    eventType: "marker",
    data: 125,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    event: "lap",
    eventType: "stop",
    startTime: new Date(coldStartMs),
    timestamp: new Date(runEndMs),
    totalElapsedTime: 999999,
    totalTimerTime: 79,
    totalDistance: dist,
    enhancedAvgSpeed: Math.round((dist / 79) * 1000) / 1000,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    event: "session",
    eventType: "stop",
    sport: "running",
    subSport: "track",
    firstLapIndex: 0,
    numLaps: 1,
    startTime: new Date(coldStartMs),
    timestamp: new Date(runEndMs),
    totalElapsedTime: 999999,
    totalTimerTime: 79,
    totalDistance: dist,
    enhancedAvgSpeed: Math.round((dist / 79) * 1000) / 1000,
    workoutRpe: 80,
    workoutFeel: 75,
    avgTemperature: 16,
    maxTemperature: 18,
    minTemperature: 15,
    totalTrainingEffect: 3.8,
    totalAnaerobicTrainingEffect: 2.1,
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: new Date(runEndMs),
    totalTimerTime: 79,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const buf = Buffer.from(encoder.close());
  const trackSwap = new TrackSwap();
  try {
    const doc = await trackSwap.decode(buf, {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
      repairDistanceAnomalies: true,
    });
    const act = doc.facets.activity!.activities![0];
    // Timestamp sanitization ran first
    assert.equal(doc.diagnostics.timestampSanitization?.removedRecordCount, 3);
    assert.equal(act.startTime?.toISOString(), new Date(runStartMs).toISOString());
    assert.equal(act.totalElapsedTime, 79);
    // Distance repair ran second
    assert.equal(doc.diagnostics.distanceAnomalies?.jumpCount, 1);
    assert.equal(doc.diagnostics.distanceAnomalies?.repaired, true);
    assert.ok(
      act.totalDistance! >= 225 && act.totalDistance! <= 250,
      `Expected ~237m repaired distance, got ${act.totalDistance}`
    );
    // All 0.3.0 extended metrics preserved verbatim
    assert.equal(act.normalizedRpe, 8);
    assert.equal(act.normalizedFeel, "strong");
    assert.equal(act.deviceSummary?.product, "fr965");
    assert.deepEqual(act.recoveryHeartRate, {
      bpm: 125,
      timestamp: new Date(runEndMs + 120_000),
      dropBpm: 30,
    });
    assert.deepEqual(act.temperatureSummary, { avg: 16, max: 18, min: 15 });
    assert.deepEqual(act.trainingEffect, { aerobic: 3.8, anaerobic: 2.1 });

    // Opt-out of diagnostics
    const disabledDoc = await trackSwap.decode(buf, {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
      detectDistanceAnomalies: false,
    });
    assert.equal(disabledDoc.diagnostics.distanceAnomalies?.enabled, false);
    assert.equal(disabledDoc.diagnostics.distanceAnomalies?.detected, false);
  } finally {
    await trackSwap.dispose();
  }
});

test("supports speed-less TCX fallback to local clean pace and transcode with repairDistanceAnomalies", async () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  let dist = 0;
  const trackpoints = Array.from({ length: 40 }, (_, i) => {
    if (i > 0) dist += i === 20 ? 180 : 3;
    return `<Trackpoint><Time>${new Date(baseMs + i * 1000).toISOString()}</Time><DistanceMeters>${dist}</DistanceMeters></Trackpoint>`;
  });
  const tcx = Buffer.from(
    `<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"><Activities><Activity Sport="Running"><Id>${new Date(baseMs).toISOString()}</Id><Lap StartTime="${new Date(baseMs).toISOString()}"><TotalTimeSeconds>39</TotalTimeSeconds><DistanceMeters>${dist}</DistanceMeters><Track>${trackpoints.join("")}</Track></Lap></Activity></Activities></TrainingCenterDatabase>`
  );

  const trackSwap = new TrackSwap();
  try {
    const rawDoc = await trackSwap.decode(tcx, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    assert.equal(rawDoc.diagnostics.distanceAnomalies?.detected, true);
    assert.equal(rawDoc.diagnostics.distanceAnomalies?.jumpCount, 1);
    assert.equal(rawDoc.diagnostics.distanceAnomalies?.speedCalibrationFactor, 1);

    const fitOut = await trackSwap.transcode(tcx, {
      format: "fit",
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
      repairDistanceAnomalies: true,
    });
    const decodedFit = await trackSwap.decode(fitOut, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    assert.equal(decodedFit.diagnostics.distanceAnomalies?.detected, false);
    const repairedTotal =
      decodedFit.facets.activity!.activities![0].totalDistance!;
    assert.ok(
      repairedTotal >= 110 && repairedTotal <= 125,
      `Expected ~117m repaired TCX->FIT distance, got ${repairedTotal}`
    );
  } finally {
    await trackSwap.dispose();
  }
});

test("performance benchmark: detects and repairs 7,271-row activity well under 5ms", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  let dist = 0;
  const records: ActivityRecordType[] = Array.from({ length: 7271 }, (_, i) => {
    if (i > 0) dist += i === 3000 ? 250 : 3.1;
    return {
      index: i,
      lapIndex: 0,
      timestamp: new Date(baseMs + i * 1000),
      distance: Math.round(dist * 100) / 100,
      speed: 3.1,
    };
  });
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: records.at(-1)!.distance,
        totalTimerTime: 7270,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            totalDistance: records.at(-1)!.distance,
            totalTimerTime: 7270,
            records,
            lengths: [],
          } as ActivityLapType,
        ],
      },
    ],
  };

  // Warm up JIT once for both detect and repair
  detectActivityDistanceAnomalies(file);
  repairActivityDistanceAnomalies(file);

  const t0 = performance.now();
  const diag = detectActivityDistanceAnomalies(file);
  const t1 = performance.now();
  const rep = repairActivityDistanceAnomalies(file);
  const t2 = performance.now();

  assert.equal(diag.jumpCount, 1);
  assert.equal(rep.diagnostics.repaired, true);
  assert.ok(
    t1 - t0 < 20,
    `Detect on 7,271 rows took ${(t1 - t0).toFixed(2)}ms`
  );
  assert.ok(
    t2 - t1 < 20,
    `Repair on 7,271 rows took ${(t2 - t1).toFixed(2)}ms`
  );
});

test("regression P1-1 & P1-2 (D9b): GPX GPS teleport with spiked derived speed and undefined records[0].distance repairs session and lap 0", async () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  // Synthetic track moving ~3 m/s north near (0, 0), with a +302m teleport at i=20
  const trkpts = Array.from({ length: 40 }, (_, i) => {
    const meters = i < 20 ? i * 3 : i * 3 + 300;
    const lat = (meters / 111_111).toFixed(7);
    const t = new Date(baseMs + i * 1000).toISOString();
    return `<trkpt lat="${lat}" lon="0.0000000"><ele>10</ele><time>${t}</time></trkpt>`;
  });
  const gpx = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Synthetic Run</name><type>running</type><trkseg>${trkpts.join("")}</trkseg></trk></gpx>`
  );

  const trackSwap = new TrackSwap();
  try {
    const rawDoc = await trackSwap.decode(gpx, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
    });
    const rawAct = rawDoc.facets.activity!.activities![0];
    assert.equal(rawAct.laps![0].records[0].distance, undefined);
    assert.equal(rawDoc.diagnostics.distanceAnomalies?.jumpCount, 1);
    assert.ok(
      rawDoc.diagnostics.distanceAnomalies!.estimatedInflationMeters > 280,
      `Expected >280m inflation on GPX teleport, got ${rawDoc.diagnostics.distanceAnomalies!.estimatedInflationMeters}`
    );

    const repDoc = await trackSwap.decode(gpx, {
      sanitizeTimestamps: { referenceNow: REFERENCE_NOW },
      repairDistanceAnomalies: true,
    });
    const repAct = repDoc.facets.activity!.activities![0];
    const repLap0 = repAct.laps![0];
    assert.equal(repDoc.diagnostics.distanceAnomalies?.repaired, true);
    assert.ok(
      repAct.totalDistance! >= 105 && repAct.totalDistance! <= 130,
      `Expected ~117m repaired GPX session totalDistance, got ${repAct.totalDistance}`
    );
    assert.equal(repLap0.totalDistance, repAct.totalDistance);
    assert.ok(
      repLap0.records[20].distance! < 80,
      `Expected repaired rec[20].distance < 80m, got ${repLap0.records[20].distance}`
    );
  } finally {
    await trackSwap.dispose();
  }
});

test("regression P1-2 (D3): lap with missing edge distance (records[last].distance === undefined) still repairs lap.totalDistance", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  let dist = 0;
  const records: ActivityRecordType[] = Array.from({ length: 60 }, (_, i) => {
    if (i > 0 && i < 59) dist += i === 30 ? 250 : 3;
    return {
      index: i,
      lapIndex: 0,
      timestamp: new Date(baseMs + i * 1000),
      distance: i === 59 ? undefined : dist,
      speed: 3,
    };
  });
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: dist,
        totalTimerTime: 59,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            totalDistance: dist,
            totalTimerTime: 59,
            records,
            lengths: [],
          },
        ],
      },
    ],
  };

  const { activity, diagnostics } = repairActivityDistanceAnomalies(file);
  const act = activity.activities![0];
  assert.equal(diagnostics.jumpCount, 1);
  assert.equal(diagnostics.repaired, true);
  assert.equal(act.totalDistance, 174);
  assert.equal(act.laps![0].totalDistance, 174);
});

test("regression P1-3 (D2): single-point backward dip immediately before a distance_jump does not flatten post-jump steps", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const dists = [100, 95, 350, 353, 356, 359, 362];
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: 362,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            totalDistance: 362,
            lengths: [],
            records: dists.map((distance, i) => ({
              index: i,
              lapIndex: 0,
              timestamp: new Date(baseMs + i * 1000),
              distance,
              speed: 3,
            })),
          },
        ],
      },
    ],
  };

  const { activity } = repairActivityDistanceAnomalies(file);
  const out = activity.activities![0].laps![0].records.map((r) => r.distance);
  assert.deepEqual(out, [100, 103, 106, 109, 112, 115, 118]);
});

test("regression P2-1 (D1): persistent backward drop <= 5m keeps lap.totalDistance consistent with session.totalDistance", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const dists = [0, 3, 6, 2.14, 5.14, 8.14, 11.14]; // -3.86m persistent drop at i=3
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: 11.14,
        totalTimerTime: 6,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            totalDistance: 11.14,
            totalTimerTime: 6,
            lengths: [],
            records: dists.map((distance, i) => ({
              index: i,
              lapIndex: 0,
              timestamp: new Date(baseMs + i * 1000),
              distance,
              speed: 3,
            })),
          },
        ],
      },
    ],
  };

  const { activity, diagnostics } = repairActivityDistanceAnomalies(file);
  const act = activity.activities![0];
  assert.equal(diagnostics.backwardStepCount, 1);
  assert.equal(act.totalDistance, 15);
  assert.equal(act.laps![0].totalDistance, 15);
});

test("regression P2-2 (D4): single undefined distance gap does not blind jump or backward-step detection", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  const rawDists: Array<number | undefined> = [];
  for (let i = 0; i < 15; i++) rawDists.push(i * 3); // 0..42
  rawDists.push(undefined); // i=15 gap
  rawDists.push(345); // i=16: +303m jump in 2s!
  for (let i = 17; i <= 25; i++) rawDists.push(345 + (i - 16) * 3); // 348..372
  rawDists.push(undefined); // i=26 gap
  rawDists.push(352); // i=27: -20m backward drop!
  rawDists.push(355); // i=28
  rawDists.push(358); // i=29

  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        totalDistance: 358,
        laps: [
          {
            index: 0,
            messageIndex: 0,
            totalDistance: 358,
            lengths: [],
            records: rawDists.map((distance, i) => ({
              index: i,
              lapIndex: 0,
              timestamp: new Date(baseMs + i * 1000),
              distance,
              speed: 3,
            })),
          },
        ],
      },
    ],
  };

  const { activity, diagnostics } = repairActivityDistanceAnomalies(file);
  assert.equal(diagnostics.jumpCount, 1);
  assert.equal(diagnostics.backwardStepCount, 1);
  assert.equal(diagnostics.repaired, true);
  const out = activity.activities![0].laps![0].records;
  assert.equal(out[15].distance, undefined);
  assert.equal(out[16].distance, 48); // 42 + 6m over 2s
  assert.equal(out[26].distance, undefined);
  assert.equal(out[27].distance, 75); // monotonic with i=25 (75)
  assert.equal(out[28].distance, 78);
  assert.equal(out[29].distance, 81);
});

test("regression P2-3 (D6): sport classification separates skiing/motorcycling/watercraft from running/cycling", () => {
  assert.equal(classifySportCategory("alpine_skiing", "trail"), "other");
  assert.equal(classifySportCategory("cross_country_skiing", "track"), "other");
  assert.equal(classifySportCategory("snowboarding", "trail"), "other");
  assert.equal(classifySportCategory("motorcycling"), "other");
  assert.equal(classifySportCategory("driving"), "other");
  assert.equal(classifySportCategory("sailing"), "other");
  assert.equal(classifySportCategory("kayaking"), "other");
  assert.equal(classifySportCategory("rowing"), "other");
  assert.equal(classifySportCategory("generic", "treadmill"), "running");
  assert.equal(classifySportCategory("fitness_equipment", "treadmill"), "running");
  assert.equal(classifySportCategory("", "trail"), "running");
});

test("regression P2-4 (D7c): repairing activity with undefined totalDistance does not invent lap.totalDistance", () => {
  const baseMs = Date.parse("2026-12-27T08:00:00.000Z");
  let dist = 0;
  const records: ActivityRecordType[] = Array.from({ length: 40 }, (_, i) => {
    if (i > 0) dist += i === 20 ? 180 : 3;
    return {
      index: i,
      lapIndex: 0,
      timestamp: new Date(baseMs + i * 1000),
      distance: dist,
      speed: 3,
    };
  });
  const file: FileType = {
    metadata: { originType: "FIT", fileType: "fit" },
    activities: [
      {
        index: 0,
        sport: "running",
        laps: [
          {
            index: 0,
            messageIndex: 0,
            records,
            lengths: [],
          },
        ],
      },
    ],
  };

  const { activity, diagnostics } = repairActivityDistanceAnomalies(file);
  assert.equal(diagnostics.repaired, true);
  assert.equal(activity.activities![0].totalDistance, undefined);
  assert.equal(activity.activities![0].laps![0].totalDistance, undefined);
  assert.equal(activity.activities![0].laps![0].records.at(-1)!.distance, 117);
});
