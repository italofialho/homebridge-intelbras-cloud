const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Camera, liveEncoderArgs } = require("../dist/camera");
const media = require("../dist/media");
function fixture() {
  const camera = Object.create(Camera.prototype);
  const socket = new EventEmitter();
  socket.close = () => {};
  const session = {
    socket,
    address: "127.0.0.1",
    port: 12345,
    key: Buffer.alloc(30),
    ssrc: 1,
    cancelled: false,
    abort: new AbortController(),
  };
  camera.sessions = new Map([["fixture", session]]);
  camera.channel = { id: 4 };
  camera.dvr = {
    channels: [{ id: 4, secondary: { codec: "H.264" } }],
    rtsp: async () => "rtsp://127.0.0.1/fixture",
  };
  camera.warnings = [];
  camera.diagnostic = (s) => camera.warnings.push(s);
  camera.info = () => {};
  camera.controller = { forceStopStreamingSession: () => {} };
  return {
    camera,
    session,
    request: {
      type: "start",
      sessionID: "fixture",
      video: { pt: 99, mtu: 1316, rtcp_interval: 1 },
    },
  };
}
test("live startup acknowledges FFmpeg spawn without waiting for progress or probing again", async (t) => {
  const { camera, session, request } = fixture();
  session.ssrc = 0xdeadbeef;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.resume = () => {};
  t.mock.method(media, "probe", async () => {
    throw Error("Unexpected duplicate probe");
  });
  const run = t.mock.method(media, "runMedia", () => child);
  t.mock.method(media, "stopMedia", () => {});
  const replies = [];
  await camera.start(request, (e) => replies.push(e));
  assert.equal(replies.length, 0);
  const args = run.mock.calls[0].arguments[0];
  assert.equal(args[args.indexOf("-ssrc") + 1], String(0xdeadbeef | 0));
  child.emit("spawn");
  assert.deepEqual(replies, [undefined]);
  child.emit("error", Error("late failure"));
  camera.stop("fixture");
  assert.equal(replies.length, 1);
});
test("blocked RTSP startup times out before Homebridge write deadline and never spawns after cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { camera, session, request } = fixture();
  let resolve;
  camera.dvr.rtsp = () => new Promise((r) => (resolve = r));
  const run = t.mock.method(media, "runMedia", () => {
    throw Error("must not spawn");
  });
  const replies = [];
  const pending = camera.start(request, (e) => replies.push(e));
  t.mock.timers.tick(7000);
  assert.equal(replies.length, 1);
  assert.match(replies[0].message, /startup timed out/);
  assert(session.abort.signal.aborted);
  resolve("rtsp://127.0.0.1/fixture");
  await pending;
  assert.equal(replies.length, 1);
  assert.equal(run.mock.callCount(), 0);
  assert.equal(camera.sessions.size, 0);
});
test("stop completes a pending startup callback exactly once", async () => {
  const { camera, request } = fixture();
  let resolve;
  camera.dvr.rtsp = () => new Promise((r) => (resolve = r));
  const replies = [];
  const pending = camera.start(request, (e) => replies.push(e));
  camera.stop("fixture");
  assert.equal(replies.length, 1);
  assert.match(replies[0].message, /cancelled/);
  resolve("rtsp://127.0.0.1/fixture");
  await pending;
  assert.equal(replies.length, 1);
});
test("HKSV advertises only the standard recording sizes a Home Hub can select", () => {
  const hap = require("@homebridge/hap-nodejs");
  let options;
  const api = { hap: Object.create(hap) };
  Object.defineProperty(api.hap, "CameraController", {
    value: class {
      constructor(o) {
        options = o;
      }
    },
  });
  const dvr = new EventEmitter();
  dvr.channels = [
    { id: 4, secondary: { codec: "H.264", width: 704, height: 480, fps: 7 } },
  ];
  const accessory = {
    addService: () => ({ updateCharacteristic: () => {} }),
    configureController: () => {},
  };
  const camera = new Camera(
    api,
    dvr,
    { id: 4, hksv: true },
    accessory,
    () => {},
    () => {},
  );
  assert.deepEqual(options.recording.options.video.resolutions, [
    [1280, 720, 30],
    [1920, 1080, 30],
  ]);
  camera.close();
});
test("live conversion honors the negotiated profile, level, bitrate ceiling and keyframe interval", () => {
  const args = liveEncoderArgs({
    width: 1920,
    height: 1080,
    fps: 30,
    max_bit_rate: 802,
    profile: 2,
    level: 2,
  });
  const value = (name) => args[args.indexOf(name) + 1];
  assert.equal(value("-profile:v"), "high");
  assert.equal(value("-level:v"), "4.0");
  assert.equal(value("-vf"), "scale=1920:1080");
  assert.equal(value("-maxrate"), "802k");
  assert.equal(value("-bufsize"), "1604k");
  assert.equal(value("-g"), "60");
});
test("live startup failure is reported and answered once", async () => {
  const { camera, request } = fixture();
  camera.dvr.rtsp = async () => {
    throw Error("synthetic failure");
  };
  const replies = [];
  await camera.start(request, (e) => replies.push(e));
  assert.equal(replies.length, 1);
  assert.deepEqual(camera.warnings, ["Live video failed: synthetic failure"]);
  assert.equal(camera.sessions.size, 0);
});
test("an unexpected FFmpeg exit is reported while a viewer stop is not", async (t) => {
  for (const viewerStopped of [false, true]) {
    const { camera, request } = fixture();
    const child = new EventEmitter();
    child.stdout = { resume: () => {} };
    const run = t.mock.method(media, "runMedia", () => child);
    const stop = t.mock.method(media, "stopMedia", () => {});
    await camera.start(request, () => {});
    child.emit("spawn");
    if (viewerStopped) camera.stop("fixture");
    run.mock.calls[0].arguments[1]();
    assert.deepEqual(
      camera.warnings,
      viewerStopped ? [] : ["Live video ended unexpectedly"],
    );
    run.mock.restore();
    stop.mock.restore();
  }
});
function hybridFixture(t, acquire) {
  const { camera, request } = fixture();
  camera.channel = { id: 4, stream: "secondary", hybridLive: true };
  camera.dvr.channels = [
    {
      id: 4,
      primary: { codec: "H.265", fps: 15 },
      secondary: { codec: "H.264", fps: 7 },
    },
  ];
  const streams = [];
  camera.dvr.rtsp = async (_id, primary) => {
    streams.push(primary ? "primary" : "secondary");
    return "rtsp://127.0.0.1/fixture";
  };
  Object.assign(request.video, {
    width: 1280,
    height: 720,
    fps: 30,
    max_bit_rate: 299,
    profile: 2,
    level: 2,
  });
  const child = new EventEmitter();
  child.stdout = { resume: () => {} };
  t.mock.method(media.conversions, "acquire", acquire);
  t.mock.method(media, "stopMedia", () => {});
  const run = t.mock.method(media, "runMedia", () => child);
  return { camera, request, streams, run };
}
test("hybrid live converts the primary stream and releases the conversion once finished", async (t) => {
  let released = 0;
  const { camera, request, streams, run } = hybridFixture(
    t,
    () => () => released++,
  );
  await camera.start(request, () => {});
  const [args, onClose] = run.mock.calls[0].arguments;
  const value = (name) => args[args.indexOf(name) + 1];
  assert.deepEqual(streams, ["primary"]);
  assert.equal(value("-c:v"), "libx264");
  assert.equal(value("-maxrate"), "2000k");
  assert.equal(value("-r"), "15");
  assert.equal(released, 0);
  onClose();
  assert.equal(released, 1);
});
test("hybrid live falls back to the configured stream while another conversion is active", async (t) => {
  const { camera, request, streams, run } = hybridFixture(t, () => {
    throw Error("Conversion limit reached");
  });
  await camera.start(request, () => {});
  const args = run.mock.calls[0].arguments[0];
  assert.deepEqual(streams, ["secondary"]);
  assert.equal(args[args.indexOf("-c:v") + 1], "copy");
  assert.deepEqual(camera.warnings, []);
});
test("hybrid live releases the conversion when the viewer leaves before the video starts", async (t) => {
  let released = 0;
  const { camera, request, run } = hybridFixture(t, () => () => released++);
  let resolve;
  camera.dvr.rtsp = () => new Promise((r) => (resolve = r));
  const pending = camera.start(request, () => {});
  camera.stop("fixture");
  resolve("rtsp://127.0.0.1/fixture");
  await pending;
  assert.equal(released, 1);
  assert.equal(run.mock.callCount(), 0);
});
