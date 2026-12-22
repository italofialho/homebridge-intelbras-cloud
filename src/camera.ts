// Session negotiation and SRTP argument structure adapted from Homebridge Camera FFmpeg.
// Apache-2.0; see NOTICE and vendor source provenance in docs/UPSTREAM.md.
import type {
  API,
  CameraStreamingDelegate,
  PrepareStreamRequest,
  PrepareStreamCallback,
  SnapshotRequest,
  SnapshotRequestCallback,
  StartStreamRequest,
  StreamingRequest,
  StreamRequestCallback,
  CameraController,
  PlatformAccessory,
} from "homebridge";
import { createSocket, Socket } from "node:dgram";
import { ChildProcess } from "node:child_process";
import { Dvr } from "./dvr";
import { ChannelConfig } from "./config";
import { conversions, probe, runMedia, stopMedia } from "./media";
import { RecordingDelegate } from "./recording";
interface Session {
  socket: Socket;
  address: string;
  port: number;
  key: Buffer;
  ssrc: number;
  process?: ChildProcess;
  timer?: NodeJS.Timeout;
  release?: () => void;
  cancelled: boolean;
  abort: AbortController;
  pendingStart?: (error?: Error) => void;
}
const H264_PROFILES = ["baseline", "main", "high"];
const H264_LEVELS = ["3.1", "3.2", "4.0"];
const LIVE_KEYFRAME_SECONDS = 2;
// Viewers ask for about 300 kbps, which hides the detail of the primary stream.
const HYBRID_MIN_BITRATE_KBPS = 2000;
type LiveVideo = Pick<
  StartStreamRequest["video"],
  "width" | "height" | "fps" | "max_bit_rate" | "profile" | "level"
>;
interface LiveSource {
  stream: "primary" | "secondary";
  convert: boolean;
  video: LiveVideo;
}
// A Home Hub only selects a recording configuration when it is offered standard
// sizes. Smaller native sources are still recorded without conversion.
const RECORDING_RESOLUTIONS: [number, number, number][] = [
  [1280, 720, 30],
  [1920, 1080, 30],
];
export function liveEncoderArgs(video: LiveVideo): string[] {
  // Apple TV enforces the negotiated profile, level and bitrate ceiling more
  // strictly than iPhone and Mac, and needs regular keyframes to join a stream.
  return [
    "-preset",
    "ultrafast",
    "-tune",
    "zerolatency",
    "-pix_fmt",
    "yuv420p",
    "-profile:v",
    H264_PROFILES[video.profile],
    "-level:v",
    H264_LEVELS[video.level],
    "-vf",
    `scale=${video.width}:${video.height}`,
    "-r",
    String(video.fps),
    "-g",
    String(video.fps * LIVE_KEYFRAME_SECONDS),
    "-b:v",
    `${video.max_bit_rate}k`,
    "-maxrate",
    `${video.max_bit_rate}k`,
    "-bufsize",
    `${video.max_bit_rate * 2}k`,
  ];
}
export class Camera implements CameraStreamingDelegate {
  readonly controller: CameraController;
  readonly recording?: RecordingDelegate;
  private sessions = new Map<string, Session>();
  constructor(
    private api: API,
    private dvr: Dvr,
    private channel: ChannelConfig,
    accessory: PlatformAccessory,
    private diagnostic: (s: string) => void,
    private info: (s: string) => void,
  ) {
    const h = api.hap;
    const resolutions: [number, number, number][] = [
      [320, 240, 15],
      [640, 360, 30],
      [640, 480, 30],
      [1280, 720, 30],
      [1920, 1080, 30],
    ];
    const detected = dvr.channels.find((c) => c.id === channel.id)?.[
      channel.stream === "primary" ? "primary" : "secondary"
    ];
    if (detected?.width && detected.height)
      resolutions.push([detected.width, detected.height, detected.fps || 25]);
    const codec = {
      profiles: [
        h.H264Profile.BASELINE,
        h.H264Profile.MAIN,
        h.H264Profile.HIGH,
      ],
      levels: [
        h.H264Level.LEVEL3_1,
        h.H264Level.LEVEL3_2,
        h.H264Level.LEVEL4_0,
      ],
    };
    const motion = accessory.addService(
      h.Service.MotionSensor,
      channel.name ?? `Camera ${channel.id}`,
    );
    let audio = () => false;
    if (channel.hksv)
      this.recording = new RecordingDelegate(
        dvr,
        channel,
        () => audio(),
        diagnostic,
        info,
      );
    this.controller = new h.CameraController({
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [h.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: { resolutions, codec },
      },
      ...(this.recording
        ? {
            recording: {
              delegate: this.recording,
              options: {
                prebufferLength: 4000,
                overrideEventTriggerOptions: [h.EventTriggerOption.MOTION],
                mediaContainerConfiguration: [
                  {
                    type: h.MediaContainerType.FRAGMENTED_MP4,
                    fragmentLength: 4000,
                  },
                ],
                video: {
                  type: h.VideoCodecType.H264,
                  parameters: codec,
                  resolutions: RECORDING_RESOLUTIONS,
                },
                audio: {
                  codecs: [
                    {
                      type: h.AudioRecordingCodecType.AAC_LC,
                      samplerate: h.AudioRecordingSamplerate.KHZ_32,
                      audioChannels: 1,
                      bitrateMode: 0,
                    },
                  ],
                },
              },
            },
            sensors: { motion },
          }
        : {}),
    });
    audio = () =>
      !!this.controller.recordingManagement?.recordingManagementService.getCharacteristic(
        h.Characteristic.RecordingAudioActive,
      ).value;
    this.controller.recordingManagement?.recordingManagementService
      .getCharacteristic(h.Characteristic.RecordingAudioActive)
      .on("change", () => this.recording?.audioChanged());
    dvr.on("motion", ({ channel: channelId, active }) => {
      if (channelId === channel.id)
        motion.updateCharacteristic(h.Characteristic.MotionDetected, active);
    });
    accessory.configureController(this.controller);
  }
  handleSnapshotRequest(
    _request: SnapshotRequest,
    callback: SnapshotRequestCallback,
  ) {
    void this.dvr.snapshot(this.channel.id).then(
      (b) => callback(undefined, b),
      () => callback(new Error("DVR snapshot unavailable")),
    );
  }
  prepareStream(
    request: PrepareStreamRequest,
    callback: PrepareStreamCallback,
  ) {
    const socket = createSocket(
      request.addressVersion === "ipv6" ? "udp6" : "udp4",
    );
    let answered = false;
    socket.on("error", () => {
      this.stop(request.sessionID);
      if (!answered) {
        answered = true;
        callback(new Error("SRTP socket unavailable"));
      }
    });
    socket.bind(0, () => {
      if (answered) return;
      answered = true;
      const ssrc =
        this.api.hap.CameraController.generateSynchronisationSource();
      const session: Session = {
        socket,
        address: request.targetAddress,
        port: request.video.port,
        key: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
        ssrc,
        cancelled: false,
        abort: new AbortController(),
      };
      this.sessions.set(request.sessionID, session);
      session.timer = setTimeout(() => this.stop(request.sessionID), 30000);
      callback(undefined, {
        video: {
          port: socket.address().port,
          ssrc,
          srtp_key: request.video.srtp_key,
          srtp_salt: request.video.srtp_salt,
        },
      });
    });
  }
  handleStreamRequest(
    request: StreamingRequest,
    callback: StreamRequestCallback,
  ) {
    if (request.type === "stop") {
      this.stop(request.sessionID);
      callback();
      return;
    }
    if (request.type === "reconfigure") {
      callback();
      return;
    }
    void this.start(request, callback);
  }
  private streamInfo(stream: LiveSource["stream"]) {
    return this.dvr.channels.find((c) => c.id === this.channel.id)?.[stream];
  }
  private selectLiveSource(session: Session, video: LiveVideo): LiveSource {
    const stream = this.channel.stream === "primary" ? "primary" : "secondary";
    if (this.channel.transcode) {
      session.release = conversions.acquire();
      return { stream, convert: true, video };
    }
    if (this.channel.hybridLive) {
      try {
        session.release = conversions.acquire();
        return {
          stream: "primary",
          convert: true,
          video: {
            ...video,
            fps: Math.min(
              video.fps,
              this.streamInfo("primary")?.fps || video.fps,
            ),
            max_bit_rate: Math.max(video.max_bit_rate, HYBRID_MIN_BITRATE_KBPS),
          },
        };
      } catch {
        // Another conversion is active; the configured stream needs none.
      }
    }
    return { stream, convert: false, video };
  }
  private async start(
    request: Extract<StreamingRequest, { type: "start" }>,
    callback: StreamRequestCallback,
  ) {
    const s = this.sessions.get(request.sessionID);
    if (!s) {
      callback(new Error("Unknown camera session"));
      return;
    }
    clearTimeout(s.timer);
    let answered = false;
    const startupTimer = setTimeout(() => {
      answer(new Error("Video startup timed out"));
      this.stop(request.sessionID);
      this.controller.forceStopStreamingSession(request.sessionID);
    }, 7000);
    const answer = (err?: Error) => {
      if (!answered) {
        answered = true;
        clearTimeout(startupTimer);
        s.pendingStart = undefined;
        if (err && !s.cancelled)
          this.diagnostic(`Live video failed: ${err.message}`);
        callback(err);
      }
    };
    s.pendingStart = answer;
    const { width, height, fps, max_bit_rate, profile, level } = request.video;
    this.info(
      `Live video requested: ${width}x${height}@${fps}, ${max_bit_rate} kbps, H.264 ${H264_PROFILES[profile]} ${H264_LEVELS[level]}`,
    );
    try {
      const live = this.selectLiveSource(s, request.video);
      this.info(
        `Live video source: ${live.stream}, ${live.convert ? `converted to ${live.video.width}x${live.video.height}@${live.video.fps}, ${live.video.max_bit_rate} kbps` : "original"}`,
      );
      const url = await this.dvr.rtsp(
          this.channel.id,
          live.stream === "primary",
        ),
        detected = this.streamInfo(live.stream);
      if (s.cancelled) throw new Error("Session cancelled");
      // Discovery already reads the selected encoder codec. Avoid opening a
      // second RTSP decoder before every live session, especially at low FPS.
      const info =
        detected && /^(h[.]?264|h[.]?265|hevc)$/i.test(detected.codec)
          ? { codec: detected.codec.toLowerCase().replace(".", "") }
          : await probe(url, s.abort.signal);
      if (s.cancelled) {
        answer(new Error("Session cancelled"));
        return;
      }
      if (info.codec !== "h264" && !live.convert)
        throw new Error(
          "Source codec is incompatible with HomeKit; explicitly enable conversion",
        );
      const address = s.address.includes(":") ? `[${s.address}]` : s.address;
      const args = [
        "-rtsp_transport",
        "tcp",
        "-i",
        url,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        "-c:v",
        live.convert ? "libx264" : "copy",
      ];
      if (live.convert) args.push(...liveEncoderArgs(live.video));
      args.push(
        "-payload_type",
        String(request.video.pt),
        "-ssrc",
        // FFmpeg accepts a signed int32; HomeKit negotiates the same 32 bits
        // as an unsigned value. Preserve the bits when the high bit is set.
        String(s.ssrc | 0),
        "-f",
        "rtp",
        "-srtp_out_suite",
        "AES_CM_128_HMAC_SHA1_80",
        "-srtp_out_params",
        s.key.toString("base64"),
        `srtp://${address}:${s.port}?rtcpport=${s.port}&pkt_size=${request.video.mtu}`,
        "-progress",
        "pipe:1",
      );
      const release = s.release;
      const p = runMedia(args, () => {
        release?.();
        if (answered && !s.cancelled)
          this.diagnostic("Live video ended unexpectedly");
        answer(new Error("Video process ended"));
        this.stop(request.sessionID);
        this.controller.forceStopStreamingSession(request.sessionID);
      });
      s.process = p;
      p.once("error", () => {
        answer(new Error("Unable to start FFmpeg"));
        this.stop(request.sessionID);
      });
      // Acknowledge process startup promptly. Media readiness and RTCP remain
      // monitored separately, without holding the HomeKit write callback open.
      p.once("spawn", () => answer());
      p.stdout!.resume();
      const arm = () => {
        clearTimeout(s.timer);
        s.timer = setTimeout(
          () => {
            this.diagnostic("Live video stopped: no response from the viewer");
            answer(new Error("Video session timed out"));
            this.stop(request.sessionID);
            this.controller.forceStopStreamingSession(request.sessionID);
          },
          Math.max(30000, request.video.rtcp_interval * 5000),
        );
      };
      s.socket.on("message", arm);
      arm();
    } catch (e) {
      answer(new Error(e instanceof Error ? e.message : "Video unavailable"));
      this.stop(request.sessionID);
    }
  }
  stop(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.cancelled = true;
    s.pendingStart?.(new Error("Session cancelled"));
    s.abort.abort();
    clearTimeout(s.timer);
    try {
      s.socket.close();
    } catch {
      /* already closed */
    }
    stopMedia(s.process);
    if (!s.process) s.release?.();
    this.sessions.delete(id);
  }
  close() {
    for (const id of this.sessions.keys()) this.stop(id);
    this.recording?.close();
  }
}
