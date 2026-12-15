/// <reference path="../src/types/@garmin__fitsdk.d.ts" />

import assert from "node:assert/strict";
import test from "node:test";
import { Decoder, Encoder, Profile, Stream } from "@garmin/fitsdk";
import TrackSwap, {
  type ActivityDeviceSummary,
  type ActivityRecoveryHeartRate,
  type EventMesgType,
  type HeartRateSourceKind,
  type WorkoutFeelLevel,
} from "../src/index.js";
import {
  extractDeviceSummary,
  extractRecoveryHeartRate,
  extractTemperatureSummary,
  extractTrainingEffect,
  normalizeFitWorkoutFeel,
  normalizeFitWorkoutRpe,
} from "../src/activity/converters.js";

test("normalizeFitWorkoutRpe maps Garmin 10..100, non-Garmin 1..9, and filters invalid values", () => {
  // Garmin 10x scale
  assert.equal(normalizeFitWorkoutRpe(10), 1);
  assert.equal(normalizeFitWorkoutRpe(20), 2);
  assert.equal(normalizeFitWorkoutRpe(40), 4);
  assert.equal(normalizeFitWorkoutRpe(70), 7);
  assert.equal(normalizeFitWorkoutRpe(75), 8);
  assert.equal(normalizeFitWorkoutRpe(100), 10);

  // Direct 1..9 values from non-Garmin producers
  assert.equal(normalizeFitWorkoutRpe(1), 1);
  assert.equal(normalizeFitWorkoutRpe(5), 5);
  assert.equal(normalizeFitWorkoutRpe(7.4), 7);
  assert.equal(normalizeFitWorkoutRpe(9), 9);

  // Invalid / sentinel values
  assert.equal(normalizeFitWorkoutRpe(0), undefined);
  assert.equal(normalizeFitWorkoutRpe(-5), undefined);
  assert.equal(normalizeFitWorkoutRpe(101), undefined);
  assert.equal(normalizeFitWorkoutRpe(255), undefined);
  assert.equal(normalizeFitWorkoutRpe(Number.NaN), undefined);
  assert.equal(normalizeFitWorkoutRpe(Number.POSITIVE_INFINITY), undefined);
  assert.equal(normalizeFitWorkoutRpe(undefined), undefined);
  assert.equal(normalizeFitWorkoutRpe(null), undefined);
  assert.equal(normalizeFitWorkoutRpe("70"), undefined);
});

test("normalizeFitWorkoutFeel maps canonical levels with tolerance and ignores non-standard values", () => {
  const cases: Array<[number, WorkoutFeelLevel]> = [
    [0, "very_weak"],
    [3, "very_weak"],
    [22, "weak"],
    [25, "weak"],
    [29, "weak"],
    [46, "normal"],
    [50, "normal"],
    [54, "normal"],
    [71, "strong"],
    [75, "strong"],
    [79, "strong"],
    [96, "very_strong"],
    [100, "very_strong"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(normalizeFitWorkoutFeel(raw), expected, `raw=${raw}`);
  }

  for (const invalid of [
    -1,
    12,
    37,
    63,
    88,
    101,
    255,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    undefined,
    null,
    "50",
  ]) {
    assert.equal(
      normalizeFitWorkoutFeel(invalid),
      undefined,
      `invalid=${String(invalid)}`,
    );
  }
});

test("extractDeviceSummary identifies primary device, chest strap vs optical vs unknown, and deduplicates sensors", () => {
  assert.equal(extractDeviceSummary(undefined), undefined);
  assert.equal(extractDeviceSummary([]), undefined);

  // Chest strap (ANT+ HRM) takes priority over built-in optical WHR; repeated messages deduplicate
  const chestStrapSummary: ActivityDeviceSummary | undefined =
    extractDeviceSummary(
      [
        {
          deviceIndex: "creator",
          manufacturer: "garmin",
          product: 4061,
          garminProduct: "edge540",
          softwareVersion: 31.33,
          serialNumber: 3443566612,
          sourceType: "local",
        },
        {
          deviceIndex: 1,
          sourceType: "local",
          localDeviceType: "whr",
          deviceType: 10,
        },
        {
          deviceIndex: 2,
          sourceType: "antplus",
          antplusDeviceType: "heartRate",
          deviceType: 120,
          manufacturer: "garmin",
          product: 4130,
          garminProduct: "hrmProPlus",
          serialNumber: 3494137634,
          antTransmissionType: 1,
        },
        {
          // Duplicate HRM record later in the workout with delayed serialNumber
          deviceIndex: 2,
          sourceType: "antplus",
          antplusDeviceType: "heartRate",
          deviceType: 120,
          manufacturer: "garmin",
          product: 4130,
          garminProduct: "hrmProPlus",
        },
        {
          deviceIndex: 3,
          sourceType: "antplus",
          antplusDeviceType: "bikePower",
          deviceType: 11,
          manufacturer: "faveroElectronics",
          product: 12,
          serialNumber: 98765,
        },
      ],
      { hasHeartRate: true },
    );

  assert.deepEqual(chestStrapSummary, {
    manufacturer: "garmin",
    product: "edge540",
    softwareVersion: "31.33",
    serialNumber: "3443566612",
    sensors: [
      {
        deviceType: "heart_rate",
        manufacturer: "garmin",
        product: "hrmProPlus",
        antTransmissionType: 1,
      },
      {
        deviceType: "bike_power",
        manufacturer: "faveroElectronics",
        product: 12,
      },
    ],
    heartRateSource: "chest_strap" satisfies HeartRateSourceKind,
    hasPowerMeter: true,
    hasFootPod: false,
  });

  // BLE heart rate sensor + BLE footpod
  const bleSummary = extractDeviceSummary(
    [
      {
        deviceIndex: 0,
        manufacturer: "coros",
        product: 100,
        productName: "COROS PACE 3",
      },
      {
        deviceIndex: 1,
        sourceType: "bluetoothLowEnergy",
        bleDeviceType: "heartRate",
        manufacturer: "polarElectro",
        productName: "Polar H10",
      },
      {
        deviceIndex: 2,
        sourceType: "bluetoothLowEnergy",
        deviceType: 6,
        manufacturer: "stryd",
        productName: "Stryd Footpod",
      },
    ],
    { hasHeartRate: true },
  );
  assert.equal(bleSummary?.manufacturer, "coros");
  assert.equal(bleSummary?.productName, "COROS PACE 3");
  assert.equal(bleSummary?.heartRateSource, "chest_strap");
  assert.equal(bleSummary?.hasPowerMeter, false);
  assert.equal(bleSummary?.hasFootPod, true);
  assert.deepEqual(
    bleSummary?.sensors.map((s) => s.deviceType),
    ["heart_rate", "footpod"],
  );

  // Optical HR when local WHR is present and session has heart rate
  const opticalSummary = extractDeviceSummary(
    [
      {
        deviceIndex: "creator",
        manufacturer: "garmin",
        garminProduct: "fr965",
      },
      {
        deviceIndex: 4,
        sourceType: "local",
        localDeviceType: "whr",
        deviceType: 10,
      },
    ],
    { hasHeartRate: true },
  );
  assert.equal(opticalSummary?.heartRateSource, "optical");
  assert.deepEqual(opticalSummary?.sensors, []);

  // Optical WHR without heart rate data in the session -> unknown
  const opticalNoHr = extractDeviceSummary(
    [
      {
        deviceIndex: "creator",
        manufacturer: "garmin",
        garminProduct: "fr965",
      },
      {
        deviceIndex: 4,
        sourceType: "local",
        localDeviceType: "whr",
      },
    ],
    { hasHeartRate: false },
  );
  assert.equal(opticalNoHr?.heartRateSource, "unknown");

  // Unknown HR source when only primary device exists without WHR or external HRM
  const unknownSummary = extractDeviceSummary(
    [{ deviceIndex: "creator", manufacturer: "zwift", product: 0 }],
    { hasHeartRate: true },
  );
  assert.equal(unknownSummary?.heartRateSource, "unknown");
});

test("extractRecoveryHeartRate handles string/enum events, bpm validation, and dropBpm", () => {
  const ts = new Date("2026-11-03T02:15:46.000Z");

  // Garmin FIT SDK camelCase 'recoveryHr'
  const fromGarmin: ActivityRecoveryHeartRate | undefined =
    extractRecoveryHeartRate(
      [
        { event: "timer", eventType: "stop", data: 0 },
        { event: "recoveryHr", eventType: "marker", data: 112, timestamp: ts },
      ],
      { endHeartRate: 141 },
    );
  assert.deepEqual(fromGarmin, {
    bpm: 112,
    timestamp: ts,
    dropBpm: 29,
  });

  // snake_case 'recovery_hr'
  const fromSnake = extractRecoveryHeartRate(
    [{ event: "recovery_hr", data: 105, timestamp: ts } satisfies EventMesgType],
    { endHeartRate: 105 },
  );
  assert.deepEqual(fromSnake, {
    bpm: 105,
    timestamp: ts,
    dropBpm: 0,
  });

  // Numeric enum 21
  const fromNumeric = extractRecoveryHeartRate([
    { event: 21, data: 98, timestamp: ts },
  ]);
  assert.deepEqual(fromNumeric, {
    bpm: 98,
    timestamp: ts,
  });

  // End HR lower than recovery HR does not emit negative dropBpm
  const noNegativeDrop = extractRecoveryHeartRate(
    [{ event: "recoveryHr", data: 130 }],
    { endHeartRate: 120 },
  );
  assert.deepEqual(noNegativeDrop, { bpm: 130 });

  // Out-of-range bpm / sentinels are ignored
  assert.equal(
    extractRecoveryHeartRate([
      { event: "recoveryHr", data: 0 },
      { event: "recoveryHr", data: 29 },
      { event: "recoveryHr", data: 221 },
      { event: "recoveryHr", data: 255 },
      { event: "recoveryHr", data: 4294967295 },
    ]),
    undefined,
  );
});

test("extractTemperatureSummary filters FIT sentinels and out-of-range values while keeping 0°C and negative values", () => {
  assert.deepEqual(
    extractTemperatureSummary({
      avgTemperature: 0,
      maxTemperature: 5,
      minTemperature: -12,
    }),
    { avg: 0, max: 5, min: -12 },
  );

  assert.deepEqual(
    extractTemperatureSummary({
      avgTemperature: 21,
      maxTemperature: 127,
      minTemperature: -128,
    }),
    { avg: 21 },
  );

  assert.equal(
    extractTemperatureSummary({
      avgTemperature: 127,
      maxTemperature: -128,
      minTemperature: 85,
    }),
    undefined,
  );

  assert.equal(
    extractTemperatureSummary({
      avgTemperature: -65,
      maxTemperature: Number.NaN,
    }),
    undefined,
  );
});

test("extractTrainingEffect extracts valid 0..5 aerobic/anaerobic values and filters sentinels", () => {
  assert.deepEqual(
    extractTrainingEffect({
      totalTrainingEffect: 3.4,
      totalAnaerobicTrainingEffect: 0,
    }),
    { aerobic: 3.4, anaerobic: 0 },
  );

  assert.deepEqual(
    extractTrainingEffect({
      totalTrainingEffect: 5,
      totalAnaerobicTrainingEffect: 25.5,
    }),
    { aerobic: 5 },
  );

  assert.equal(
    extractTrainingEffect({
      totalTrainingEffect: -0.1,
      totalAnaerobicTrainingEffect: 5.1,
    }),
    undefined,
  );

  assert.equal(extractTrainingEffect({}), undefined);
});

test("end-to-end FIT decode extracts all 6 normalized metrics and preserves raw fields", async () => {
  const start = new Date("2026-12-01T08:00:00.000Z");
  const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 4061,
    serialNumber: 3443566612,
    timeCreated: start,
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: start,
    deviceIndex: "creator",
    manufacturer: "garmin",
    product: 4061,
    softwareVersion: 31.33,
    serialNumber: 3443566612,
    sourceType: "local",
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: start,
    deviceIndex: 2,
    sourceType: "antplus",
    deviceType: 120,
    manufacturer: "garmin",
    product: 4130,
    serialNumber: 3494137634,
    antTransmissionType: 1,
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: start,
    deviceIndex: 3,
    sourceType: "antplus",
    deviceType: 11,
    manufacturer: "garmin",
    product: 100,
    serialNumber: 123456,
  });
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: start,
    event: "timer",
    eventType: "start",
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: at(0),
    distance: 0,
    heartRate: 135,
    power: 210,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: at(600),
    distance: 4500,
    heartRate: 158,
    power: 245,
  });
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: at(720), // 2 minutes post-activity recovery HR
    event: "recoveryHr",
    eventType: "marker",
    data: 124,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    startTime: start,
    timestamp: at(600),
    totalElapsedTime: 600,
    totalTimerTime: 600,
    totalDistance: 4500,
    event: "lap",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    startTime: start,
    timestamp: at(600),
    totalElapsedTime: 600,
    totalTimerTime: 600,
    totalDistance: 4500,
    sport: "cycling",
    subSport: "road",
    firstLapIndex: 0,
    numLaps: 1,
    avgHeartRate: 147,
    maxHeartRate: 158,
    workoutRpe: 70,
    workoutFeel: 75,
    avgTemperature: 21,
    maxTemperature: 23,
    minTemperature: 19,
    totalTrainingEffect: 3.6,
    totalAnaerobicTrainingEffect: 1.4,
    event: "session",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: at(600),
    totalTimerTime: 600,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const buffer = Buffer.from(encoder.close());
  assert.deepEqual(new Decoder(Stream.fromBuffer(buffer)).read().errors, []);

  const swap = new TrackSwap();
  try {
    const doc = await swap.decode(buffer, { format: "fit", includeNative: true });
    const activity = doc.facets.activity?.activities?.[0];
    assert.ok(activity);

    // Raw FIT fields remain untouched for backwards compatibility
    assert.equal(activity.workoutRpe, 70);
    assert.equal(activity.workoutFeel, 75);

    // 6 new canonical fields
    assert.equal(activity.normalizedRpe, 7);
    assert.equal(activity.normalizedFeel, "strong");
    assert.deepEqual(activity.temperatureSummary, {
      avg: 21,
      max: 23,
      min: 19,
    });
    assert.deepEqual(activity.trainingEffect, {
      aerobic: 3.6,
      anaerobic: 1.4,
    });
    assert.deepEqual(activity.recoveryHeartRate, {
      bpm: 124,
      timestamp: at(720),
      dropBpm: 34,
    });
    assert.deepEqual(activity.deviceSummary, {
      manufacturer: "garmin",
      product: "edge540",
      softwareVersion: "31.33",
      serialNumber: "3443566612",
      sensors: [
        {
          deviceType: "heart_rate",
          manufacturer: "garmin",
          product: "hrmProPlus",
          antTransmissionType: 1,
        },
        {
          deviceType: "bike_power",
          manufacturer: "garmin",
          product: 100,
        },
      ],
      heartRateSource: "chest_strap",
      hasPowerMeter: true,
      hasFootPod: false,
    });

    // Raw deviceInfoMesgs/eventMesgs are not bloated onto canonical ActivityType
    assert.equal(activity.deviceInfoMesgs, undefined);
    assert.equal(activity.eventMesgs, undefined);

    // Native output retains session-scoped deviceInfoMesgs and eventMesgs
    const native = doc.native as {
      sessionMesgs?: Array<{
        deviceInfoMesgs?: unknown[];
        eventMesgs?: unknown[];
      }>;
    };
    assert.equal(native.sessionMesgs?.[0]?.deviceInfoMesgs?.length, 3);
    assert.equal(native.sessionMesgs?.[0]?.eventMesgs?.length, 2);
  } finally {
    await swap.dispose();
  }
});

test("end-to-end multi-session triathlon FIT isolates sensors, recoveryHr, and metrics per session", async () => {
  const base = new Date("2026-12-01T07:00:00.000Z");
  const atMin = (minutes: number) =>
    new Date(base.getTime() + minutes * 60_000);

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "garmin",
    product: 4315, // fr965
    serialNumber: 111222333,
    timeCreated: base,
  });

  // Creator reported once at the beginning of the multisport activity
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: atMin(0),
    deviceIndex: "creator",
    manufacturer: "garmin",
    product: 4315,
    softwareVersion: 19.18,
    serialNumber: 111222333,
    sourceType: "local",
  });
  // Session 0 (Swim): optical WHR only
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: atMin(1),
    deviceIndex: 1,
    sourceType: "local",
    deviceType: 10,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: atMin(1),
    distance: 50,
    heartRate: 138,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: atMin(20),
    distance: 1500,
    heartRate: 150,
  });
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: atMin(22),
    event: "recoveryHr",
    eventType: "marker",
    data: 120,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 0,
    startTime: atMin(0),
    timestamp: atMin(20),
    totalElapsedTime: 1200,
    totalTimerTime: 1200,
    totalDistance: 1500,
    event: "lap",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 0,
    startTime: atMin(0),
    timestamp: atMin(20),
    totalElapsedTime: 1200,
    totalTimerTime: 1200,
    totalDistance: 1500,
    firstLapIndex: 0,
    numLaps: 1,
    sport: "swimming",
    avgHeartRate: 144,
    workoutRpe: 40,
    workoutFeel: 50,
    avgTemperature: 26,
    totalTrainingEffect: 2.5,
    event: "session",
    eventType: "stop",
  });

  // Session 1 (Bike): chest strap + power meter
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: atMin(26),
    deviceIndex: 2,
    sourceType: "antplus",
    deviceType: 120,
    manufacturer: "garmin",
    product: 4130,
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: atMin(26),
    deviceIndex: 3,
    sourceType: "antplus",
    deviceType: 11,
    manufacturer: "garmin",
    product: 300,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: atMin(26),
    distance: 100,
    heartRate: 152,
    power: 220,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: atMin(85),
    distance: 40000,
    heartRate: 164,
    power: 230,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 1,
    startTime: atMin(25),
    timestamp: atMin(85),
    totalElapsedTime: 3600,
    totalTimerTime: 3600,
    totalDistance: 40000,
    event: "lap",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 1,
    startTime: atMin(25),
    timestamp: atMin(85),
    totalElapsedTime: 3600,
    totalTimerTime: 3600,
    totalDistance: 40000,
    firstLapIndex: 1,
    numLaps: 1,
    sport: "cycling",
    avgHeartRate: 158,
    workoutRpe: 80,
    workoutFeel: 25,
    avgTemperature: 18,
    totalTrainingEffect: 4.1,
    totalAnaerobicTrainingEffect: 0.8,
    event: "session",
    eventType: "stop",
  });

  // Session 2 (Run): optical WHR + footpod + post-race recoveryHr
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: atMin(91),
    deviceIndex: 1,
    sourceType: "local",
    deviceType: 10,
  });
  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: atMin(91),
    deviceIndex: 4,
    sourceType: "antplus",
    deviceType: 124,
    manufacturer: "stryd",
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: atMin(91),
    distance: 100,
    heartRate: 162,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: atMin(130),
    distance: 10000,
    heartRate: 176,
  });
  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: atMin(132),
    event: "recoveryHr",
    eventType: "marker",
    data: 136,
  });
  encoder.onMesg(Profile.MesgNum.LAP, {
    messageIndex: 2,
    startTime: atMin(90),
    timestamp: atMin(130),
    totalElapsedTime: 2400,
    totalTimerTime: 2400,
    totalDistance: 10000,
    event: "lap",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    messageIndex: 2,
    startTime: atMin(90),
    timestamp: atMin(130),
    totalElapsedTime: 2400,
    totalTimerTime: 2400,
    totalDistance: 10000,
    firstLapIndex: 2,
    numLaps: 1,
    sport: "running",
    avgHeartRate: 169,
    workoutRpe: 100,
    workoutFeel: 0,
    totalTrainingEffect: 4.8,
    totalAnaerobicTrainingEffect: 2.1,
    event: "session",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: atMin(130),
    totalTimerTime: 7200,
    numSessions: 3,
    type: "autoMultiSport",
    event: "activity",
    eventType: "stop",
  });

  const buffer = Buffer.from(encoder.close());
  assert.deepEqual(new Decoder(Stream.fromBuffer(buffer)).read().errors, []);

  const swap = new TrackSwap();
  try {
    const file = await swap.decodeActivity(buffer, { format: "fit" });
    const activities = file.activities ?? [];
    assert.equal(activities.length, 3);

    // Swim
    assert.equal(activities[0].normalizedRpe, 4);
    assert.equal(activities[0].normalizedFeel, "normal");
    assert.equal(activities[0].deviceSummary?.product, "fr965");
    assert.equal(activities[0].deviceSummary?.heartRateSource, "optical");
    assert.equal(activities[0].deviceSummary?.hasPowerMeter, false);
    assert.equal(activities[0].deviceSummary?.hasFootPod, false);
    assert.deepEqual(activities[0].recoveryHeartRate, {
      bpm: 120,
      timestamp: atMin(22),
      dropBpm: 30,
    });
    assert.deepEqual(activities[0].temperatureSummary, { avg: 26 });
    assert.deepEqual(activities[0].trainingEffect, { aerobic: 2.5 });

    // Bike
    assert.equal(activities[1].normalizedRpe, 8);
    assert.equal(activities[1].normalizedFeel, "weak");
    assert.equal(activities[1].deviceSummary?.product, "fr965");
    assert.equal(activities[1].deviceSummary?.heartRateSource, "chest_strap");
    assert.equal(activities[1].deviceSummary?.hasPowerMeter, true);
    assert.equal(activities[1].deviceSummary?.hasFootPod, false);
    assert.equal(activities[1].recoveryHeartRate, undefined);
    assert.deepEqual(activities[1].temperatureSummary, { avg: 18 });
    assert.deepEqual(activities[1].trainingEffect, {
      aerobic: 4.1,
      anaerobic: 0.8,
    });

    // Run
    assert.equal(activities[2].normalizedRpe, 10);
    assert.equal(activities[2].normalizedFeel, "very_weak");
    assert.equal(activities[2].deviceSummary?.product, "fr965");
    assert.equal(activities[2].deviceSummary?.heartRateSource, "optical");
    assert.equal(activities[2].deviceSummary?.hasPowerMeter, false);
    assert.equal(activities[2].deviceSummary?.hasFootPod, true);
    assert.deepEqual(activities[2].recoveryHeartRate, {
      bpm: 136,
      timestamp: atMin(132),
      dropBpm: 40,
    });
    assert.equal(activities[2].temperatureSummary, undefined);
    assert.deepEqual(activities[2].trainingEffect, {
      aerobic: 4.8,
      anaerobic: 2.1,
    });
  } finally {
    await swap.dispose();
  }
});

test("remains backwards-compatible for minimal FIT files without extended metrics", async () => {
  const start = new Date("2026-12-01T10:00:00.000Z");
  const end = new Date("2026-12-01T10:05:00.000Z");

  const encoder = new Encoder();
  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    type: "activity",
    manufacturer: "development",
    product: 1,
    timeCreated: start,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: start,
    distance: 0,
  });
  encoder.onMesg(Profile.MesgNum.RECORD, {
    timestamp: end,
    distance: 1000,
  });
  encoder.onMesg(Profile.MesgNum.SESSION, {
    startTime: start,
    timestamp: end,
    totalElapsedTime: 300,
    totalTimerTime: 300,
    totalDistance: 1000,
    sport: "running",
    event: "session",
    eventType: "stop",
  });
  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: end,
    totalTimerTime: 300,
    numSessions: 1,
    type: "manual",
    event: "activity",
    eventType: "stop",
  });

  const buffer = Buffer.from(encoder.close());
  const swap = new TrackSwap();
  try {
    const file = await swap.decodeActivity(buffer, { format: "fit" });
    const activity = file.activities?.[0];
    assert.ok(activity);
    assert.equal(activity.normalizedRpe, undefined);
    assert.equal(activity.normalizedFeel, undefined);
    assert.equal(activity.deviceSummary, undefined);
    assert.equal(activity.recoveryHeartRate, undefined);
    assert.equal(activity.temperatureSummary, undefined);
    assert.equal(activity.trainingEffect, undefined);
  } finally {
    await swap.dispose();
  }
});
