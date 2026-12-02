/**
 * The page's one connection to PetPlay's XR bridge (utils/xr-client-bridge.ts), shared by every
 * input source: the 2D controller (desktop.ts) and the WebXR presenter. One socket per page, so
 * switching between 2D and WebXR never reconnects, and one sequence, which the bridge requires
 * to only go up.
 *
 * The bridge drives one client at a time and hands control to the newest; a page that was taken
 * over (close code 4001) waits for `takeControl()` instead of grabbing it back.
 */
import type { SourceFov } from "./xrTypes";

/** Column-major 4×4 device-from-tip transform per hand, as SteamVR reports it. */
export type BridgeAim = { left?: number[]; right?: number[] };
export type BridgeState = "connecting" | "ready" | "taken-over" | "offline";
/**
 * What the keys drive (the bridge decides): `vrchat` while VRChat has the scene and the SteamVR
 * dashboard is closed, else `steamvr`.
 */
export type BridgeMode = { mode: "steamvr" | "vrchat"; app: string | null; dashboard: boolean };

export class Bridge {
  /** Last sequence sent; every `xr-frame` takes the next one. */
  sequence = 0;
  state: BridgeState = "connecting";
  /** The synthetic headset's left-eye tangents (the right eye mirrors them). */
  fov: SourceFov = { left: 1, right: 1, up: 1, down: 1 };
  ipd = 0.063;
  aim: BridgeAim = {};
  mode: BridgeMode = { mode: "steamvr", app: null, dashboard: false };
  /** One eye's half of the streamed picture, in pixels. */
  eyeSize: [number, number] = [960, 1080];
  /** Connection state changed. */
  onChange?: () => void;
  /** The synthetic eyes changed (`fov`, `ipd`). */
  onEyes?: () => void;
  /**
   * The PetPlay display that has the keyboard (clicked or scrolled last), or null: while set, the
   * page's keys are typed into that display's desktop (`sendKey`).
   */
  keyboardDisplay: string | null = null;
  /** `keyboardDisplay` changed. */
  onKeyboard?: () => void;
  private m2Sequence = 0;
  private readonly m2Requests = new Map<number, (handled: boolean) => void>();

  /** Ask PetPlay at press time; hovering alone never gives a display the keyboard. */
  desktopM2(hand: "left" | "right", down: boolean): Promise<boolean> {
    if (!this.ready) return Promise.resolve(false);
    const request = ++this.m2Sequence;
    return new Promise((resolve) => {
      this.m2Requests.set(request, resolve);
      this.send({ version: 1, type: "desktop-m2", request, hand, down }, true);
    });
  }

  private finishM2Requests(): void {
    for (const resolve of this.m2Requests.values()) resolve(false);
    this.m2Requests.clear();
  }

  private socket?: WebSocket;
  private retry = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly heartbeat: ReturnType<typeof setInterval>;

  constructor(private readonly url: string) {
    const parsed = new URL(url, location.href);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw Error("XR bridge URL must use WebSocket");
    }
    this.url = parsed.href;
    this.heartbeat = setInterval(() => this.send({ type: "heartbeat" }), 2000);
    this.connect();
  }

  get ready(): boolean {
    return this.state === "ready";
  }

  /**
   * Latest-wins: drops the message rather than queue latency behind a slow link, unless
   * `reliable` (a one-off state change, not a pose).
   */
  /** A key (`KeyboardEvent.code`) for the desktop of `keyboardDisplay`. */
  sendKey(code: string, down: boolean): void {
    this.send({ version: 1, type: "desktop-key", code, down }, true);
  }

  send(message: unknown, reliable = false): void {
    const socket = this.socket;
    if (
      this.ready && socket?.readyState === WebSocket.OPEN &&
      (reliable || socket.bufferedAmount < 8192)
    ) socket.send(JSON.stringify(message));
  }

  /** Takes control back from whichever browser took it over. */
  takeControl(): void {
    if (this.state !== "taken-over") return;
    this.connect();
  }

  close(): void {
    this.finishM2Requests();
    clearInterval(this.heartbeat);
    clearTimeout(this.timer);
    this.state = "offline";
    this.socket?.close();
  }

  /** Asks the bridge for other synthetic eyes; it answers with `xr-bridge-eyes`. */
  requestEyes(eyes: {
    fovTangents: [number, number, number, number];
    ipdMeters?: number;
    renderWidth?: number;
    renderHeight?: number;
  }): void {
    this.send({ version: 1, type: "display-eyes", eyes }, true);
  }

  private applySource(source: Record<string, any> | undefined) {
    const t = source?.fovTan as SourceFov | undefined;
    if (
      [t?.left, t?.right, t?.up, t?.down].every((n) =>
        typeof n === "number" && n > 0.05 && n < 10
      )
    ) this.fov = t!;
    const ipd = source?.ipdMeters;
    if (typeof ipd === "number" && (ipd === 0 || (ipd > 0.03 && ipd < 0.1))) this.ipd = ipd;
    const [w, h] = [source?.displayEyeWidth, source?.displayEyeHeight];
    if (Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0) this.eyeSize = [w, h];
  }

  private applyAim(aim: Record<string, unknown> | undefined) {
    this.aim = {};
    for (const hand of ["left", "right"] as const) {
      const m = aim?.[hand];
      if (Array.isArray(m) && m.length === 16 && m.every(Number.isFinite)) this.aim[hand] = m;
    }
  }

  private set(state: BridgeState) {
    this.state = state;
    this.onChange?.();
  }

  private connect() {
    clearTimeout(this.timer);
    this.set("connecting");
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message?.version !== 1) return socket.close();
      if (message.type === "xr-bridge-eyes") {
        // The synthetic eyes switched (2D's view, or a headset's own).
        this.applySource(message.source);
        this.onEyes?.();
        return;
      }
      if (message.type === "xr-bridge-aim") {
        // The controller models changed (e.g. to VRChat's aim): their tips with them.
        this.applyAim(message.aim);
        return;
      }
      if (message.type === "xr-bridge-m2") {
        this.m2Requests.get(message.request)?.(message.handled === true);
        this.m2Requests.delete(message.request);
        return;
      }
      if (message.type === "xr-bridge-keyboard") {
        this.keyboardDisplay = typeof message.display === "string" ? message.display : null;
        this.onKeyboard?.();
        return;
      }
      if (message.type === "xr-bridge-mode") {
        this.mode = {
          mode: message.mode === "vrchat" ? "vrchat" : "steamvr",
          app: typeof message.app === "string" ? message.app : null,
          dashboard: message.dashboard === true,
        };
        return;
      }
      // Newer bridges may say more; only a bad hello ends the connection.
      if (message.type !== "xr-bridge") return;
      this.applySource(message.source);
      this.mode = { mode: "steamvr", app: null, dashboard: false };
      this.keyboardDisplay = null;
      this.applyAim(message.aim);
      // A new connection starts the bridge's sequence check afresh.
      this.sequence = 0;
      this.retry = 0;
      this.set("ready");
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.finishM2Requests();
      if (event.code === 4001) return this.set("taken-over");
      if (this.state === "offline") return;
      this.set("connecting");
      // Back off up to 5 s; the lab may be restarting.
      this.timer = setTimeout(() => this.connect(), Math.min(5000, 250 * 2 ** this.retry++));
    };
  }
}
