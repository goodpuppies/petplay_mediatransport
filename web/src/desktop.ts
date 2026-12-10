/**
 * The 2D controller: mouse and keyboard drive the synthetic SteamVR headset and hands through
 * the page's bridge, so the stream on the canvas can be used directly. SteamVR, VRChat and
 * PetPlay can't tell it from a headset. See markdown/lab/README.md (the 2D controller).
 *
 * The cursor is the aiming controller's ray: the right one, or the left after H. The cursor pixel gives a ray from the shown eye
 * (the synthetic headset's own tangents and IPD); the right hand is placed so that its tip,
 * SteamVR's target ray for the controller's render model, lies on that ray a little in front
 * of the eye. Because the ray starts on the eye's line of sight, it covers the cursor pixel at
 * every depth: whatever is drawn under the cursor is what each application's own ray hits.
 *
 * The controller models are hidden while 2D drives the hands (the right one would sit in front
 * of the eye) and shown again for WebXR or when the page disconnects.
 *
 * Mouse: point; left button trigger (Alt: grip, to grab); right-click desktop or right-drag outside displays to look; wheel stick
 * (Shift: sideways).
 * Keys (canvas focused): WASD move, Q/E down/up, G grip, Z/X A/B (with Shift: left X/Y),
 * C stick click, M system (SteamVR dashboard), arrows left stick.
 *
 * While VRChat has the scene and the dashboard is closed (the bridge's `vrchat` mode), the keys
 * play VRChat through its Touch bindings instead of moving the head: WASD the left stick (walk;
 * Shift: slower), Q/E the right stick (turn), Space right A (jump), R the other hand's upper
 * button (VRChat's menu: tap for the quick menu, hold for the radial). Opening the dashboard gives
 * the keys back to SteamVR.
 *
 * VRChat's menus attach to the hand that opened them. In VRChat mode that hand (the non-aiming
 * one) always holds the menu pose, in front of the eyes and turned to face them, following the
 * view. The page can't see VRChat's menu state, so it keeps none: whatever VRChat has open is
 * readable.
 *
 * Tab (VRChat running) opens a text box for VRChat. OSC can't type into VRChat's own keyboard,
 * so Enter puts the text on the lab machine's clipboard (through the bridge) for that keyboard's
 * paste key; Shift+Enter posts it to the chatbox instead (OSC `/chatbox/input`). Tab or Esc
 * closes.
 *
 * Clicking or scrolling a PetPlay display gives it the keyboard (PetPlay's own focus, reported by
 * the bridge): every key, Tab and the modifiers included, is then typed into that display's
 * desktop instead of moving the head or playing VRChat. A click anywhere else gives the keys back.
 *
 * Holding R past a tap holds the menu button until VRChat opens the radial (it opens on the
 * release, `MENU_BUTTON_HOLD_MS`); while R stays held after that, the mouse drives that hand's
 * stick (moving away from where it was when the radial opened) and the left button its trigger:
 * point at an entry and click. Letting go of R centres the stick and gives the mouse back.
 */
import type { Bridge } from "./bridge";
import type { StreamView } from "./view";

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];
type Hand = "left" | "right";
type HandInput = {
  trigger: number;
  grip: number;
  joystick: [number, number];
  joystickClick: boolean;
  system: boolean;
  a: boolean;
  b: boolean;
};

const qMul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qConj = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
const qAxis = (axis: Vec3, angle: number): Quat => {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
};
function qRotate(q: Quat, v: Vec3): Vec3 {
  const r = qMul(qMul(q, [v[0], v[1], v[2], 0]), qConj(q));
  return [r[0], r[1], r[2]];
}
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(...a));

/** Rotation whose columns are the given orthonormal axes. */
function qFromAxes(x: Vec3, y: Vec3, z: Vec3): Quat {
  const [m00, m10, m20] = x, [m01, m11, m21] = y, [m02, m12, m22] = z;
  const trace = m00 + m11 + m22;
  let q: Quat;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
  }
  const n = Math.hypot(...q);
  return q.map((c) => c / n) as Quat;
}

/** Pose of the tip in device space, from a column-major 4×4. */
function tipOffset(m: number[] | undefined): { position: Vec3; rotation: Quat } {
  if (!m) return { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  return {
    position: [m[12], m[13], m[14]],
    rotation: qFromAxes([m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]),
  };
}


/** tan of half the 2D view's horizontal field of view: 1 is 90°. */
const HORIZONTAL_TANGENT = 1;
/** The left stick's deflection for WASD with Shift held in VRChat mode: a slow walk. */
const SLOW_STICK = 0.35;
/**
 * How long a held R keeps VRChat's menu button down: long enough for VRChat to take it as a hold,
 * which opens the radial (Action) menu on the release (the vrlab recipe holds 900 ms). A shorter
 * R tap releases it early: the quick menu.
 */
const MENU_BUTTON_HOLD_MS = 900;
/** Mouse travel (CSS px) for full stick deflection while R steers the radial menu. */
const RADIAL_STICK_PIXELS = 120;
/**
 * The menu hand, in the head's frame (x toward its own side), and its base pitch: the vrlab
 * recipe's pose (`utils/vrlab/camera.ts`), moved and turned below so the quick menu, which sits
 * beside the hand, is centred and square-on.
 */
const MENU_VIEW_OFFSET: Vec3 = [0.19, -0.01, -0.55];
const MENU_VIEW_PITCH = Math.PI / 4;
/**
 * Turns the hand once the menu is up so VRChat's quick menu (which sits beside the hand) faces
 * the eyes square-on, in degrees, in the head's frame (mirrored for the right hand): yaw about
 * up, pitch about right, roll about the view axis. Tuned against the stream.
 */
const MENU_VIEW_TURN = { yaw: -23, pitch: 30, roll: -13 };
const DEG = Math.PI / 180;
/**
 * How far in front of the eye the aiming controller sits on the cursor ray (m): at arm's length
 * the controller and the avatar's hand are small and pivot around the camera instead of filling
 * the view. Its tip, where the laser starts, is wherever the model puts it on that ray (anywhere
 * on it keeps the laser on the cursor pixel at every depth): the 2D model's tip is back near the
 * eye, so a window closer than the controller is still in front of the laser.
 */
const CONTROLLER_DISTANCE = 0.4;
const LOOK_RADIANS_PER_PIXEL = 0.0025;
/** How long one wheel notch holds the stick (ms); see `onWheel`. */
const WHEEL_NOTCH_MS = 60;
const MOVE_METRES_PER_SECOND = 1.2;

/** What the page hands this module: it lives in the page shell and outlives every swap. */
export type DesktopContext = {
  canvas: HTMLCanvasElement;
  bridge: Bridge;
  /** Which part of the picture the canvas shows. */
  getView(): StreamView;
  /** False while a WebXR session drives the devices. */
  active(): boolean;
  /**
   * Opens the page's own text field for VRChat (its server-rendered UI) instead of this module's;
   * false when there is none.
   */
  openText?(): boolean;
};
/** State carried into the next build of this module (hot swap). */
export type DesktopSnapshot = {
  head: { position: Vec3; yaw: number; pitch: number };
  cursor: [number, number];
  modelsHidden: boolean | null;
  aimHand?: Hand;
};
export type DesktopControl = {
  /** The ray, aiming hand, menu state and hand poses last sent, for checks from DevTools. */
  readonly state: Record<string, unknown>;
  snapshot(): DesktopSnapshot;
  close(): void;
};

/**
 * Built separately (`dist/desktop.js`) and swapped by the page whenever it is rebuilt
 * (hot.ts): `previous` is the outgoing build's snapshot, so the view doesn't jump.
 */
export function createDesktopControl(
  { canvas, bridge, getView, active, openText }: DesktopContext,
  previous?: DesktopSnapshot,
): DesktopControl {
  const head = previous
    ? { ...previous.head, position: [...previous.head.position] as Vec3 }
    : { position: [0, 1.6, 0] as Vec3, yaw: 0, pitch: 0 };
  // Cursor in canvas coordinates (0..1); straight ahead until the mouse arrives.
  let cursor: [number, number] = previous?.cursor ?? [0.5, 0.5];
  let looking = false, trigger = false, grip = false;
  let m2Hand: Hand | null = null;
  let m2Gesture = 0;
  let aimHand: Hand = previous?.aimHand ?? "right";
  /** When R went down (VRChat mode), and the mouse travel since the radial opened. */
  let menuPressedAt: number | null = null;
  let radialStick: [number, number] = [0, 0];
  /** While R steers the radial: the left button pulls the menu hand's trigger. */
  let radialTrigger = false;
  const steeringRadial = (now = performance.now()) =>
    menuPressedAt != null && now - menuPressedAt >= MENU_BUTTON_HOLD_MS;
  let wheel: [number, number] = [0, 0], wheelUntil = 0;
  const keys = new Set<string>();
  const state: Record<string, unknown> = {};

  canvas.tabIndex = 0;
  canvas.style.outline = "none";
  canvas.style.cursor = "crosshair";
  const help = document.createElement("p");
  help.textContent =
    "2D control: point with the mouse · click trigger · Alt+click grab · right-drag look · " +
    "wheel stick · WASD move, Q/E down/up · G grip · Z/X A/B (Shift: left X/Y) · " +
    "C stick click · M dashboard · arrows left stick · H swap aiming hand · in VRChat: WASD " +
    "walk (Shift slower), Q/E turn, Space jump, Tab text (Enter copies for VRChat's keyboard, Shift+Enter chatbox), R menu (tap: quick menu; hold: radial, then " +
    "mouse steers and click selects while R is held)";
  help.className = "overlay";
  help.hidden = true;
  Object.assign(help.style, {
    bottom: "12px",
    width: "min(900px, calc(100vw - 32px))",
    margin: "0",
    padding: "10px 14px",
    background: "rgba(16,19,24,.9)",
    color: "#9eb6ce",
    borderRadius: "6px",
  });
  canvas.after(help);
  const helpButton = document.createElement("button");
  helpButton.textContent = "Controls";
  helpButton.onclick = () => {
    help.hidden = !help.hidden;
    canvas.focus();
  };
  // Text for VRChat, opened with Tab, under the picture.
  const chat = document.createElement("input");
  chat.type = "text";
  chat.maxLength = 2048;
  chat.placeholder =
    "Text for VRChat · Enter: copy (paste in VRChat's keyboard) · Shift+Enter: chatbox · Tab/Esc closes";
  chat.hidden = true;
  chat.className = "overlay";
  Object.assign(chat.style, { bottom: "12px", width: "min(900px, calc(100vw - 32px))", font: "16px sans-serif" });
  canvas.after(chat);
  const openChat = () => {
    keys.clear();
    if (openText?.()) return;
    chat.hidden = false;
    chat.focus();
  };
  const closeChat = () => {
    chat.hidden = true;
    canvas.focus();
  };
  chat.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      const to = event.shiftKey ? "chatbox" : "clipboard";
      if (chat.value) {
        bridge.send({ version: 1, type: "vrchat-text", text: chat.value.slice(0, to === "chatbox" ? 144 : 2048), to }, true);
      }
      chat.value = "";
      closeChat();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      closeChat();
    }
  });
  const status = document.createElement("span");
  const takeButton = document.createElement("button");
  takeButton.textContent = "Take control";
  takeButton.onclick = () => bridge.takeControl();
  document.querySelector("header")?.append(status, takeButton, helpButton);
  const showState = () => {
    status.textContent = {
      ready: " · 2D control" + (bridge.mode.mode === "vrchat" ? " · VRChat" : "") +
        (bridge.keyboardDisplay != null ? " · keys → desktop" : "") +
        (aimHand === "left" ? " · aiming left" : ""),
      connecting: " · 2D control connecting",
      "taken-over": " · Controlled from another browser",
      offline: " · No control",
    }[bridge.state];
    // For the page's UI.
    state.control = status.textContent.replace(/^ · /, "");
    state.takenOver = bridge.state === "taken-over";
    takeButton.hidden = bridge.state !== "taken-over";
  };
  // What the driver was last asked to show; a new connection starts from the driver's default.
  let modelsHidden: boolean | null = previous?.modelsHidden ?? null;
  const previousOnChange = bridge.onChange;
  bridge.onChange = () => {
    previousOnChange?.();
    modelsHidden = null;
    showState();
  };
  showState();

  const setCursor = (event: PointerEvent | MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    cursor = [
      Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    ];
  };
  const onPointerDown = (event: PointerEvent) => {
    canvas.focus();
    if (event.button === 0 && steeringRadial()) {
      // Selecting a radial entry: the menu hand's trigger, the cursor stays where it was.
      radialTrigger = true;
      canvas.setPointerCapture(event.pointerId);
    } else if (event.button === 0) {
      setCursor(event);
      // Alt+click grabs (grip) instead of pulling the trigger.
      if (event.altKey) grip = true;
      else trigger = true;
      canvas.setPointerCapture(event.pointerId);
    } else if (event.button === 2) {
      if (m2Hand != null) return;
      setCursor(event);
      m2Hand = aimHand;
      const gesture = ++m2Gesture;
      canvas.setPointerCapture(event.pointerId);
      void bridge.desktopM2(aimHand, true).then((handled) => {
        if (handled || gesture !== m2Gesture || m2Hand == null) return;
        // Free look gives the keys back immediately, without waiting for the focus poll.
        releaseTyped();
        bridge.keyboardDisplay = null;
        bridge.onKeyboard?.();
        looking = true;
        void canvas.requestPointerLock?.()?.catch(() => { looking = false; });
      });
    }
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent) => {
    if (looking && document.pointerLockElement === canvas) {
      head.yaw -= event.movementX * LOOK_RADIANS_PER_PIXEL;
      head.pitch = Math.max(
        -1.5,
        Math.min(1.5, head.pitch - event.movementY * LOOK_RADIANS_PER_PIXEL),
      );
    } else if (steeringRadial()) {
      // The radial menu's stick, from the mouse's travel since it opened (screen y is down).
      const k = 1 / RADIAL_STICK_PIXELS;
      let [x, y] = [radialStick[0] + event.movementX * k, radialStick[1] - event.movementY * k];
      const length = Math.hypot(x, y);
      if (length > 1) [x, y] = [x / length, y / length];
      radialStick = [x, y];
    } else if (!looking) setCursor(event);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (event.button === 0) trigger = grip = radialTrigger = false;
    if (event.button === 2) {
      if (m2Hand != null) void bridge.desktopM2(m2Hand, false);
      m2Hand = null;
      ++m2Gesture;
      looking = false;
      if (document.pointerLockElement === canvas) document.exitPointerLock();
    }
  };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const step = -Math.sign(event.deltaY) * 0.8;
    wheel = event.shiftKey ? [-step, 0] : [0, step];
    // A notch holds the stick this long. PetPlay scrolls a display 60 clicks/s and pushes a held
    // window 2 m/s at full stick, so 60 ms at 0.8 is about 3 desktop clicks or 10 cm a notch
    // (120 ms made it 6 clicks, twice what a mouse wheel notch feels like).
    wheelUntil = performance.now() + WHEEL_NOTCH_MS;
  };
  const onContextMenu = (event: Event) => event.preventDefault();
  // Keys typed into a PetPlay display's desktop and not yet released there.
  const typed = new Set<string>();
  const releaseTyped = () => {
    for (const code of typed) bridge.sendKey(code, false);
    typed.clear();
  };
  const typingToDesktop = () => bridge.keyboardDisplay != null && bridge.state === "ready";
  const previousOnKeyboard = bridge.onKeyboard;
  bridge.onKeyboard = () => {
    previousOnKeyboard?.();
    if (typingToDesktop()) keys.clear(); // a held W must not keep walking
    else releaseTyped();
    showState();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (typingToDesktop()) {
      // The browser keeps its own shortcuts it won't give up (Ctrl+W, Ctrl+T); all else goes.
      event.preventDefault();
      // The desktop repeats a held key itself.
      if (event.repeat || typed.has(event.code)) return;
      typed.add(event.code);
      bridge.sendKey(event.code, true);
      return;
    }
    // Alt alone would toggle the browser's menu bar; it is the grab modifier here.
    if (event.key === "Alt") event.preventDefault();
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === "Tab") {
      event.preventDefault();
      if (bridge.mode.app === "vrchat") openChat();
      return;
    }
    if (event.code === "KeyH" && !event.repeat) {
      aimHand = aimHand === "right" ? "left" : "right";
      showState();
    }
    keys.add(event.code);
    event.preventDefault();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (typed.delete(event.code)) {
      bridge.sendKey(event.code, false);
      event.preventDefault();
      return;
    }
    keys.delete(event.code);
  };
  const onBlur = () => {
    releaseTyped();
    keys.clear();
    trigger = grip = false;
    if (m2Hand != null) void bridge.desktopM2(m2Hand, false);
    m2Hand = null;
    ++m2Gesture;
    looking = false;
    if (document.pointerLockElement === canvas) document.exitPointerLock();
  };
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContextMenu);
  canvas.addEventListener("keydown", onKeyDown);
  canvas.addEventListener("keyup", onKeyUp);
  canvas.addEventListener("blur", onBlur);

  /** The cursor's ray in tracking space, from the eye the canvas shows under it. */
  function cursorRay(rotation: Quat): { origin: Vec3; direction: Vec3 } {
    const view = getView();
    let [u, v] = cursor;
    let eye: Hand = view === "left" ? "left" : "right";
    if (view === "stereo") {
      eye = u < 0.5 ? "left" : "right";
      u = (u % 0.5) * 2;
    }
    // The left eye's tangents; the right eye mirrors them (as the presenter draws them).
    const fov = bridge.fov;
    const left = eye === "left" ? fov.left : fov.right;
    const right = eye === "left" ? fov.right : fov.left;
    // The picture's top row is at +up.
    const local: Vec3 = [-left + u * (left + right), fov.up - v * (fov.up + fov.down), -1];
    const eyeOffset: Vec3 = [(eye === "left" ? -0.5 : 0.5) * bridge.ipd, 0, 0];
    return {
      origin: add(head.position, qRotate(rotation, eyeOffset)),
      direction: normalize(qRotate(rotation, local)),
    };
  }

  /** The raw controller pose that puts this hand's tip at `position`, facing `direction`. */
  /**
   * The raw controller pose that puts this hand's tip at `position`, facing `direction`. In VRChat
   * mode the bridge switches to models whose tip is VRChat's own pointer ray, and sends their tips
   * (`bridge.aim`), so that ray is what lands there.
   */
  function handPose(hand: Hand, position: Vec3, direction: Vec3, up: Vec3) {
    // Tip axes: −z along the ray, y as close to the head's up as the ray allows.
    const x = normalize(cross(direction, up));
    const y = cross(x, direction);
    const tipRotation = qFromAxes(x, y, scale(direction, -1));
    const tip = tipOffset(bridge.aim[hand]);
    // raw · tip = aim  →  raw = aim · tip⁻¹
    const rotation = qMul(tipRotation, qConj(tip.rotation));
    return {
      position: add(position, scale(qRotate(rotation, tip.position), -1)),
      rotation,
    };
  }

  /**
   * How far along the cursor ray to put `hand`'s tip so the controller itself sits
   * {@link CONTROLLER_DISTANCE} out: the tip's offset from the controller, measured along its
   * own aim (−z), is how far ahead of the controller it is.
   */
  function tipDistance(hand: Hand): number {
    const tip = tipOffset(bridge.aim[hand]);
    const ahead = -qRotate(qConj(tip.rotation), tip.position)[2];
    return CONTROLLER_DISTANCE + ahead;
  }

  let last = performance.now();
  let frame = 0, shownVrchat = false;
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!bridge.ready) return;
    // Taking over from a headset (or connecting): hide the hand's model, which sits just in
    // front of the eye, and give the eyes the picture's own aspect so 2D is not stretched. Both
    // eyes sit at the head centre (IPD 0): a flat view of one eye has no use for stereo, and
    // head-locked things (PetPlay's wrist HUD) then sit where they were placed in either eye. A
    // headset entering VR sends its views and gets its own eyes back from the bridge.
    if (modelsHidden !== active()) {
      modelsHidden = active();
      bridge.send({ version: 1, type: "controller-models", hidden: modelsHidden }, true);
      if (modelsHidden) {
        const [width, height] = bridge.eyeSize;
        const vertical = HORIZONTAL_TANGENT * height / width;
        bridge.requestEyes({
          fovTangents: [HORIZONTAL_TANGENT, HORIZONTAL_TANGENT, vertical, vertical],
          ipdMeters: 0,
          renderWidth: width,
          renderHeight: height,
        });
      }
    }
    if (!active()) return;

    const yawRotation = qAxis([0, 1, 0], head.yaw);
    const rotation = qMul(yawRotation, qAxis([1, 0, 0], head.pitch));
    const axis = (plus: string, minus: string) => (keys.has(plus) ? 1 : 0) - (keys.has(minus) ? 1 : 0);
    const shift = keys.has("ShiftLeft") || keys.has("ShiftRight");
    const vrchat = bridge.mode.mode === "vrchat";
    if (vrchat !== shownVrchat) {
      shownVrchat = vrchat;
      showState();
    }
    // VRChat mode: WASD and Q/E are sticks for VRChat; the head stays put.
    const move: Vec3 = vrchat
      ? [0, 0, 0]
      : [axis("KeyD", "KeyA"), axis("KeyE", "KeyQ"), -axis("KeyW", "KeyS")];
    if (move.some((c) => c !== 0)) {
      const horizontal = qRotate(yawRotation, [move[0], 0, move[2]]);
      head.position = add(
        head.position,
        scale(add(horizontal, [0, move[1], 0]), MOVE_METRES_PER_SECOND * dt),
      );
      head.position[1] = Math.max(0.2, Math.min(2.5, head.position[1]));
    }

    // VRChat's menu button on the non-aiming hand (left Y / right B both open it).
    const menuHand: Hand = aimHand === "right" ? "left" : "right";
    const menuKey = vrchat && keys.has("KeyR");
    if (menuKey && menuPressedAt == null) {
      menuPressedAt = now;
      radialStick = [0, 0];
    }
    if (!menuKey && menuPressedAt != null) {
      menuPressedAt = null;
      radialStick = [0, 0];
      radialTrigger = false;
    }
    // Down for a tap's length, or until VRChat has taken it as a hold (the radial opens then).
    const menuButton = menuPressedAt != null && now - menuPressedAt < MENU_BUTTON_HOLD_MS;
    const steering = steeringRadial(now);

    const ray = cursorRay(rotation);
    const up = qRotate(rotation, [0, 1, 0]);
    const poses = {} as Record<Hand, { position: Vec3; rotation: Quat }>;
    poses[aimHand] = handPose(
      aimHand,
      add(ray.origin, scale(ray.direction, tipDistance(aimHand))),
      ray.direction,
      up,
    );
    const side = menuHand === "left" ? -1 : 1;
    if (vrchat) {
      // Always ready to show VRChat's menus: raw controller pose in the head's frame.
      const offset = MENU_VIEW_OFFSET;
      poses[menuHand] = {
        position: add(head.position, qRotate(rotation, [side * offset[0], offset[1], offset[2]])),
        rotation: qMul(
          rotation,
          qMul(
            qMul(
              // Tuned on the left hand; the right one mirrors yaw and roll.
              qAxis([0, 1, 0], -side * MENU_VIEW_TURN.yaw * DEG),
              qAxis([1, 0, 0], MENU_VIEW_TURN.pitch * DEG),
            ),
            qMul(
              qAxis([0, 0, 1], -side * MENU_VIEW_TURN.roll * DEG),
              qAxis([1, 0, 0], MENU_VIEW_PITCH),
            ),
          ),
        ),
      };
    } else {
      // The other hand waits low by its hip, out of view, pointing ahead and down.
      poses[menuHand] = handPose(
        menuHand,
        add(head.position, qRotate(yawRotation, [side * 0.25, -0.6, -0.15])),
        qRotate(yawRotation, normalize([0, -0.5, -1])),
        qRotate(yawRotation, [0, 1, 0]),
      );
    }
    const wheelStick = now < wheelUntil ? wheel : [0, 0] as [number, number];
    // Q/E turn in VRChat (its right stick rotates); the wheel still scrolls.
    const turn = vrchat ? axis("KeyE", "KeyQ") : 0;
    const rightInput: HandInput = {
      trigger: 0,
      grip: 0,
      joystick: turn ? [turn, 0] : wheelStick,
      joystickClick: keys.has("KeyC"),
      system: false,
      a: (keys.has("KeyZ") && !shift) || (vrchat && keys.has("Space")),
      b: keys.has("KeyX") && !shift,
    };
    let walk: [number, number] = [axis("ArrowRight", "ArrowLeft"), axis("ArrowUp", "ArrowDown")];
    if (vrchat) {
      const keysWalk: [number, number] = [axis("KeyD", "KeyA"), axis("KeyW", "KeyS")];
      const length = Math.hypot(...keysWalk);
      if (length > 0) {
        const k = (shift ? SLOW_STICK : 1) / length;
        walk = [keysWalk[0] * k, keysWalk[1] * k];
      }
    }
    const leftInput: HandInput = {
      trigger: 0,
      grip: 0,
      joystick: walk,
      joystickClick: false,
      // The left menu button is SteamVR's dashboard on Touch (the right one is reserved),
      // as in the headset presenter.
      system: keys.has("KeyM"),
      a: keys.has("KeyZ") && shift,
      b: keys.has("KeyX") && shift,
    };
    const inputs = { left: leftInput, right: rightInput };
    // The mouse's trigger and grab go to the aiming hand; R to the other one's menu button.
    inputs[aimHand].trigger = trigger ? 1 : 0;
    inputs[aimHand].grip = grip || keys.has("KeyG") ? 1 : 0;
    if (menuButton) inputs[menuHand].b = true;
    if (steering) {
      inputs[menuHand].joystick = radialStick;
      inputs[menuHand].trigger = radialTrigger ? 1 : 0;
    }
    const right = poses.right, left = poses.left;
    bridge.send({
      version: 1,
      type: "xr-frame",
      sequence: ++bridge.sequence,
      time: now,
      head: { position: head.position, rotation },
      right: { pose: right, input: rightInput },
      left: { pose: left, input: leftInput },
    });
    Object.assign(state, { head: { ...head }, cursor, ray, aimHand, steering, right, left });
  };
  frame = requestAnimationFrame(tick);

  return {
    state,
    snapshot: () => ({ head, cursor, modelsHidden, aimHand }),
    close() {
      cancelAnimationFrame(frame);
      if (m2Hand != null) void bridge.desktopM2(m2Hand, false);
      m2Hand = null;
      ++m2Gesture;
      bridge.onChange = previousOnChange;
      bridge.onKeyboard = previousOnKeyboard;
      releaseTyped();
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
      canvas.removeEventListener("keydown", onKeyDown);
      canvas.removeEventListener("keyup", onKeyUp);
      canvas.removeEventListener("blur", onBlur);
      help.remove();
      helpButton.remove();
      chat.remove();
      status.remove();
      takeButton.remove();
    },
  };
}
