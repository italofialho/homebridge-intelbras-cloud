const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const media = require("../dist/media");
const { RecordingDelegate } = require("../dist/recording");
const configuration = {
  prebufferLength: 4000,
  mediaContainerConfiguration: { fragmentLength: 4000 },
  videoCodec: {
    resolution: [1280, 720, 30],
    parameters: { bitRate: 2000, profile: 2, level: 2, iFrameInterval: 4000 },
  },
  audioCodec: { samplerate: 3, bitrate: 32, audioChannels: 1 },
};
async function start(t, source, bitrate) {
  t.mock.method(media, "probe", async () => source);
  t.mock.method(media, "stopMedia", () => {});
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  const run = t.mock.method(media, "runMedia", () => child);
  const warnings = [];
  const messages = [];
  const delegate = new RecordingDelegate(
    {
      rtsp: async () => "rtsp://127.0.0.1/fixture",
      channels: [{ id: 2, secondary: { codec: "H.264", bitrate } }],
    },
    { id: 2, stream: "secondary", transcode: false },
    () => false,
    (s) => warnings.push(s),
    (s) => messages.push(s),
  );
  delegate.updateRecordingConfiguration(configuration);
  delegate.updateRecordingActive(true);
  await new Promise((resolve) => setImmediate(resolve));
  t.after(() => delegate.close());
  return { run, child, warnings, messages };
}
const native = { codec: "h264", width: 704, height: 480, fps: 15 };
for (const [name, bitrate] of [
  ["known", 512],
  ["unknown", 0],
])
  test(`HKSV copies a source smaller than the selected format with ${name} bitrate`, async (t) => {
    const { run, warnings, messages } = await start(t, native, bitrate);
    assert.deepEqual(warnings, []);
    assert.equal(run.mock.callCount(), 1);
    const args = run.mock.calls[0].arguments[0];
    assert.equal(args[args.indexOf("-c:v") + 1], "copy");
    assert.deepEqual(messages, [
      "HKSV format selected by the Home Hub: 1280x720@30",
      "HKSV recording enabled",
    ]);
  });
for (const [name, source, bitrate, expected] of [
  [
    "larger picture",
    { ...native, width: 1920, height: 1080 },
    512,
    /cannot supply/,
  ],
  ["higher frame rate", { ...native, fps: 60 }, 512, /cannot supply/],
  ["HEVC codec", { ...native, codec: "hevc" }, 512, /cannot supply/],
  ["higher bitrate", native, 4096, /bitrate requires/],
])
  test(`HKSV without conversion rejects a source with ${name}`, async (t) => {
    const { run, warnings } = await start(t, source, bitrate);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], expected);
  });
// Home Hubs select Baseline even when Main and High are offered, and decode all three.
for (const profile of [66, 77, 100])
  test(`HKSV starts the prebuffer for a source with H.264 profile ${profile}`, async (t) => {
    const { child, warnings, messages } = await start(t, native, 512);
    const moov = Buffer.alloc(24);
    moov.writeUInt32BE(24);
    moov.write("moov", 4);
    moov.write("avcC", 12);
    moov[17] = profile;
    moov[19] = 30;
    child.stdout.emit("data", moov);
    assert.deepEqual(warnings, []);
    assert.equal(
      messages.at(-1),
      `HKSV prebuffer running: 704x480@15, H.264 profile ${profile} level 3, original`,
    );
  });
test("HKSV reports a stream without H.264 configuration", async (t) => {
  const { child, warnings } = await start(t, native, 512);
  const moov = Buffer.alloc(8);
  moov.writeUInt32BE(8);
  moov.write("moov", 4);
  child.stdout.emit("data", moov);
  assert.deepEqual(warnings, ["Missing H.264 configuration"]);
});
