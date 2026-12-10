import { drawStreamFrame, showsWholePicture, type StreamView } from "./view";
import { attachRemoteInput } from "./input";
import { Bridge } from "./bridge";
import type * as Desktop from "./desktop";
import { hotModule, watchPageBuild } from "./hot";
import { sessionInit, type SourcePose, startXr, type XrStats, xrSupported } from "./xr";
import { connectReceiver, createReceiverStats } from "./receiver";
/**
 * The page's UI drawn by the lab's UI server (PetPlay's `labui/`), loaded from `/ui/overlay.js`
 * when the page has a bridge. It replaces the DOM header while it is connected; these are the
 * parts of its contract (`labui/protocol.ts`) the page implements.
 */
type XrMode = "vr" | "ar";
type PageAction =
  | { type: "view"; view: StreamView }
  | { type: "fullscreen" }
  | { type: "xr"; mode: XrMode }
  | { type: "takeControl" }
  | { type: "text"; text: string; to: "clipboard" | "chatbox" };
type Overlay = { openText(): boolean; detach(): void };
type OverlayModule = {
  attach(host: {
    state(): unknown;
    act(action: PageAction): void;
    showChrome(show: boolean): void;
    reload(build: string): void;
  }): Overlay;
};
const canvas = document.querySelector<HTMLCanvasElement>("#video")!;
const context = canvas.getContext("2d", { alpha: false })!;
const requestedView = new URLSearchParams(location.search).get("view");
let view: StreamView = requestedView === "left" || requestedView === "stereo"
  ? requestedView
  : "right";
const viewSelect = document.createElement("select");
viewSelect.setAttribute("aria-label", "Video view");
for (
  const [value, label] of [["right", "Single eye"], ["left", "Left eye"], [
    "stereo",
    "Stereo",
  ]]
) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  viewSelect.append(option);
}
viewSelect.value = view;
document.querySelector("header")?.append(viewSelect);
// Replaced by the source's real geometry once the catalog arrives.
let source = { width: 1920, height: 1080 };
Object.assign(canvas.style, {
  width: "auto",
  height: "auto",
  maxWidth: "100vw",
  maxHeight: "100dvh",
});
const fullscreenButton = document.createElement("button");
fullscreenButton.textContent = "Fullscreen";
const toggleFullscreen = () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().then(() => canvas.focus());
};
fullscreenButton.onclick = toggleFullscreen;
document.addEventListener("fullscreenchange", () => {
  fullscreenButton.textContent = document.fullscreenElement ? "Exit fullscreen" : "Fullscreen";
});
document.querySelector("header")?.append(fullscreenButton);
function updateView() {
  canvas.width = showsWholePicture(view) ? source.width : source.width / 2;
  canvas.height = source.height;
}
updateView();
viewSelect.onchange = () => {
  view = viewSelect.value as StreamView;
  updateView();
};

const statusText = document.querySelector("#status")!;
/** The status line; the overlaid bar stays up while the stream isn't live. */
const status = {
  get textContent() {
    return statusText.textContent;
  },
  set textContent(text: string | null) {
    statusText.textContent = text;
    if (text?.startsWith("Live")) document.body.dataset.live = "";
    else delete document.body.dataset.live;
  },
};
const stats = {
  ...createReceiverStats(new URLSearchParams(location.search)),
  marker: [] as number[][],
  xr: {
    latencyMs: [],
    warpDegrees: [],
    posed: 0,
    unposed: 0,
    presenterErrors: [],
  } as XrStats,
  poseAgeUs: [] as number[],
};
(window as any).petplayStream = stats;
const measure = new URLSearchParams(location.search).has("measure");
const small = document.createElement("canvas");
small.width = 480;
small.height = 270;
const analysis = small.getContext("2d", { willReadFrequently: true })!;
async function main() {
  const config = await (await fetch("/config.json")).json();
  const url = new URL(config.url);
  // `?media=HOST` sends the media connection somewhere other than the page's host, such as
  // the source's LAN address while the page itself comes through a tailnet HTTPS proxy. The
  // certificate is pinned by hash, so an IP literal works.
  url.hostname = new URLSearchParams(location.search).get("media") ?? location.hostname;
  const options = new URLSearchParams(location.search);
  const immediate = options.has("immediate");
  // While a WebXR session runs, its frame loop takes pictures instead of the page canvas.
  let xrActive = false;
  const receiver = await connectReceiver({
    url,
    fingerprint: config.fingerprint,
    stats,
    bufferMs: Number(options.get("buffer") ?? 20),
    software: options.has("software"),
    direct: () => immediate && !xrActive ? (frame) => drawStreamFrame(context, frame, canvas, view) : undefined,
    onStatus: (text) => status.textContent = text,
  });
  // Per-picture receive and decode times (performance.now ms by picture timestamp), for pacing
  // analysis from DevTools.
  (window as any).petplayPictureTimes = receiver.times;
  const { meta, takeDue, clearPending } = receiver;
  const inputAddress = new URLSearchParams(location.search).get("input");
  const closeInput = inputAddress
    ? attachRemoteInput(canvas, inputAddress, () => view)
    : undefined;
  // A single-view source has no eye halves to choose between.
  const sideBySide = meta.stereo === "side-by-side";
  source = { width: meta.width, height: meta.height };
  if (!sideBySide) {
    view = "full";
    viewSelect.remove();
  }
  updateView();
  // One bridge connection for the page: the 2D controller drives SteamVR while no WebXR session
  // does. A served HTTPS page finds the bridge on its own origin (`deno task lab` mounts it at
  // /xr); `?xr=URL` points elsewhere; `?xr=` alone runs without one.
  const bridgeUrl = options.has("xr")
    ? options.get("xr") || undefined
    : location.protocol === "https:"
    ? `wss://${location.host}/xr`
    : undefined;
  const bridge = bridgeUrl && sideBySide ? new Bridge(bridgeUrl) : undefined;
  let overlay: Overlay | undefined;
  /** WebXR as the UI sees it; filled in below for a side-by-side source. */
  const xrPage = {
    vr: false,
    ar: false,
    active: null as XrMode | null,
    starting: false,
    toggle: (_mode: XrMode) => {},
  };
  // `?input=` (PetPlay's own pointer input) and the 2D controller both own the canvas pointer.
  // Hot-swapped on every rebuild (hot.ts); the rest of this page reloads itself instead.
  const desktopContext: Desktop.DesktopContext = {
    canvas,
    bridge: bridge!,
    getView: () => view,
    active: () => !xrActive,
    openText: () => overlay?.openText() ?? false,
  };
  const desktop = bridge && !inputAddress
    ? await hotModule<typeof Desktop, Desktop.DesktopSnapshot, Desktop.DesktopControl>(
      "desktop",
      (module, previous) => module.createDesktopControl(desktopContext, previous),
    ).catch((error) => {
      stats.errors.push(`2D control: ${error}`);
      return undefined;
    })
    : undefined;
  Object.defineProperty(window, "petplayDesktop", { get: () => desktop?.current.state });
  const stopPageWatch = await watchPageBuild("viewer", () => !xrActive);
  let animation = 0, stopped = false;
  function present(now: number) {
    if (stopped) return;
    const ready = xrActive ? undefined : takeDue(now);
    if (ready) {
      try {
        drawStreamFrame(context, ready, canvas, view);
        if (measure && sideBySide && stats.presented % 15 === 0) {
          analysis.drawImage(canvas, 0, 0, 480, 270);
          const p = analysis.getImageData(0, 0, 480, 270).data;
          const count = [0, 0], sum = [0, 0];
          for (let y = 0; y < 270; y++) {
            for (let x = 0; x < 480; x++) {
              const i = (y * 480 + x) * 4;
              if (p[i] > 180 && p[i + 1] < 70 && p[i + 2] < 70) {
                const e = x < 240 ? 0 : 1;
                count[e]++;
                sum[e] += x - e * 240;
              }
            }
          }
          if (count.every((n) => n > 20) && stats.marker.length < 256) {
            stats.marker.push(sum.map((n, i) => n / count[i]));
          }
        }
      } catch (error) {
        stats.errors.push(`Presentation: ${error}`);
      } finally {
        ready.close();
      }
    }
    animation = requestAnimationFrame(present);
  }
  animation = requestAnimationFrame(present);
  let endXr: (() => void) | undefined;
  // Head pose each picture was rendered for, by video timestamp (microseconds).
  const poses = new Map<number, SourcePose>();
  const poseTrack = receiver.broadcast.track("pose").subscribe();
  (async () => {
    for (;;) {
      const group = await poseTrack.recvGroup();
      if (!group) return;
      for (;;) {
        const frame = await group.readFrame();
        if (!frame) break;
        const p = frame.payload;
        if (p.length !== 48) continue;
        const v = new DataView(p.buffer, p.byteOffset, 48);
        const f = (i: number) => v.getFloat32(i, true);
        const pose: SourcePose = {
          sequence: Number(v.getBigUint64(8, true)),
          rotation: [f(16), f(20), f(24), f(28)],
          position: [f(32), f(36), f(40)],
          ageUs: v.getUint32(44, true),
        };
        poses.set(Number(v.getBigUint64(0)), pose);
        stats.poseAgeUs.push(pose.ageUs);
        if (stats.poseAgeUs.length > 600) stats.poseAgeUs.shift();
        if (poses.size > 300) poses.delete(poses.keys().next().value!);
      }
    }
  })().catch((error) => stats.errors.push(`Pose track: ${error}`));
  const keyHex = options.get("xrKey") ?? "ff00ff";
  const keyRgb = /^[0-9a-fA-F]{6}$/.test(keyHex) ? parseInt(keyHex, 16) : 0xff00ff;
  if (sideBySide) {
    const modes = ["immersive-vr", "immersive-ar"] as const;
    type Mode = typeof modes[number];
    const support = await Promise.all(modes.map((mode) => xrSupported(mode)));
    const buttons = new Map<Mode, HTMLButtonElement>();
    let activeMode: Mode | null = null;
    let starting = false;
    const label = (mode: Mode) => mode === "immersive-ar" ? "AR" : "VR";
    const updateButtons = () => {
      xrPage.active = activeMode === null ? null : activeMode === "immersive-ar" ? "ar" : "vr";
      xrPage.starting = starting;
      for (const [mode, button] of buttons) {
        button.textContent = `${activeMode === mode ? "Exit" : "Enter"} ${label(mode)}`;
        button.disabled = starting || (activeMode !== null && activeMode !== mode);
        button.title = activeMode !== null && activeMode !== mode
          ? `Exit ${label(activeMode)} first` : "";
      }
    };
    const enter = async (mode: Mode, granted?: XRSession) => {
      if (activeMode !== null || starting) {
        await granted?.end();
        return;
      }
      starting = true;
      updateButtons();
      try {
        endXr = await startXr({
          mode,
          passthroughKey: [(keyRgb >> 16 & 255) / 255, (keyRgb >> 8 & 255) / 255, (keyRgb & 255) / 255],
          takeFrame: (now) => takeDue(now, true),
          framerate: meta.framerate,
          poseFor: (timestamp) => poses.get(timestamp),
          warp: options.get("warp") !== "0",
          stats: stats.xr,
          bridge,
          angularVelocity: options.has("xrAngular"),
          status: (text) => status.textContent = text,
          onEnd: () => {
            xrActive = false;
            activeMode = null;
            endXr = undefined;
            starting = false;
            updateButtons();
          },
        }, granted);
        clearPending();
        xrActive = true;
        activeMode = mode;
        starting = false;
        updateButtons();
      } catch (error) {
        starting = false;
        updateButtons();
        stats.errors.push(`XR: ${error}`);
        status.textContent = `XR: ${error}`;
      }
    };
    // Offer once on page load; exiting returns to both page buttons without re-entering.
    // xrMode selects the preferred prompt; both supported modes have page buttons.
    const preferred: Mode = options.get("xrMode") === "ar" ? "immersive-ar" : "immersive-vr";
    const offer = () => {
      if (!buttons.has(preferred) || activeMode !== null || starting) return;
      navigator.xr?.offerSession?.(preferred, sessionInit)
        .then((session) => enter(preferred, session))
        .catch(() => {});
    };
    for (const [index, mode] of modes.entries()) {
      if (!support[index]) continue;
      const button = document.createElement("button");
      buttons.set(mode, button);
      button.onclick = () => {
        if (activeMode === mode) endXr?.();
        else void enter(mode);
      };
      document.querySelector("header")?.append(button);
    }
    [xrPage.vr, xrPage.ar] = support;
    xrPage.toggle = (mode) => {
      const xrMode: Mode = mode === "ar" ? "immersive-ar" : "immersive-vr";
      if (activeMode === xrMode) endXr?.();
      else if (support[modes.indexOf(xrMode)]) void enter(xrMode);
    };
    updateButtons();
    offer();
  }
  const host: Parameters<OverlayModule["attach"]>[0] = {
    state: () => ({
      status: statusText.textContent ?? "",
      live: statusText.textContent?.startsWith("Live") ?? false,
      view,
      views: sideBySide ? ["right", "left", "stereo"] : [],
      xr: { vr: xrPage.vr, ar: xrPage.ar, active: xrPage.active, starting: xrPage.starting },
      control: String(desktop?.current.state.control ?? ""),
      takenOver: desktop?.current.state.takenOver === true,
      fullscreen: document.fullscreenElement != null,
    }),
    act(action) {
      if (action.type === "view") {
        if (!sideBySide) return;
        view = action.view;
        viewSelect.value = view;
        updateView();
      } else if (action.type === "fullscreen") toggleFullscreen();
      else if (action.type === "xr") xrPage.toggle(action.mode);
      else if (action.type === "takeControl") bridge?.takeControl();
      else if (action.type === "text") {
        bridge?.send({ version: 1, type: "vrchat-text", text: action.text, to: action.to }, true);
      }
    },
    showChrome(show) {
      if (show) delete document.body.dataset.overlay;
      else document.body.dataset.overlay = "";
    },
    reload(build) {
      overlay?.detach();
      overlay = undefined;
      void loadOverlay(build);
    },
  };
  // `?ui=0` keeps the page's own header; `?ui=1` loads the UI without a bridge (a view-only page).
  const loadOverlay = async (build?: string) => {
    const url = `/ui/overlay.js${build ? `?v=${build}` : ""}`;
    try {
      const module = await import(url) as OverlayModule;
      if (!stopped) overlay = module.attach(host);
    } catch (error) {
      stats.errors.push(`UI: ${error}`);
    }
  };
  if ((bridge && options.get("ui") !== "0") || options.get("ui") === "1") void loadOverlay();
  // The worker sends a picture every display frame, still scene or not: nothing for 3 s means
  // the stream is gone (a lab restart), and the session just waits. Reload once it's back.
  let lastReceived = -1, quietSince = performance.now();
  const watchdog = setInterval(() => {
    if (stats.received !== lastReceived) {
      lastReceived = stats.received;
      quietSince = performance.now();
    } else if (performance.now() - quietSince > 3000 && document.visibilityState === "visible") {
      clearInterval(watchdog);
      status.textContent = "Stream lost · reconnecting…";
      void reloadWhenBack();
    }
  }, 500);
  try {
    await receiver.run();
  } finally {
    clearInterval(watchdog);
    stopped = true;
    overlay?.detach();
    endXr?.();
    poseTrack.close();
    closeInput?.();
    desktop?.stop();
    stopPageWatch();
    bridge?.close();
    cancelAnimationFrame(animation);
  }
}
/**
 * A stream that was live and ended (the lab restarted its worker or gateway): reload once the
 * gateway answers again. A page that never connected doesn't retry, so a broken page doesn't loop.
 */
async function reloadWhenBack() {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      if ((await fetch("/config.json", { cache: "no-store" })).ok) return location.reload();
    } catch { /* Not back yet. */ }
  }
}
main().catch((error) => {
  stats.errors.push(String(error));
  status.textContent = String(error);
  console.error(error);
}).finally(() => {
  if (!stats.connected) return;
  status.textContent += " · reconnecting…";
  void reloadWhenBack();
});
