// Starts (or reuses) a Chrome with its own profile and a local DevTools port, and hands back the Flow tab.
// The window runs off-screen in the background and only comes on screen to sign in (see hideWindow / showWindow).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CDP } from "./cdp.js";
import { FlowPage, sleep } from "./page.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOME = process.env.FLOW_BRIDGE_HOME || join(homedir(), ".flow-bridge");
export const PROFILE_DIR = join(HOME, "chrome-profile");
export const DOWNLOAD_DIR = join(HOME, "downloads");
export const OUTPUT_DIR = process.env.FLOW_BRIDGE_OUT || join(ROOT, "output");
export const LIBRARY_DIR = process.env.FLOW_BRIDGE_LIBRARY || join(ROOT, "library");
export const PORT = Number(process.env.FLOW_BRIDGE_PORT || 9333);
export const FLOW_URL = "https://flow.google.com/?hl=en";
const BASE = `http://127.0.0.1:${PORT}`;

const CHROME_PATHS = [
  process.env.FLOW_BRIDGE_CHROME,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
].filter(Boolean);

async function versionInfo() {
  try {
    const r = await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

export async function chromeRunning() {
  return Boolean(await versionInfo());
}

export async function launchChrome() {
  const exe = CHROME_PATHS.find((p) => existsSync(p));
  if (!exe) throw new Error("Google Chrome not found. Set FLOW_BRIDGE_CHROME to chrome.exe.");
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    exe,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      // Keep the Flow tab rendering at full speed while the window is behind others or minimised: without these,
      // every synthetic click waits seconds for a frame that a hidden window never draws.
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      FLOW_URL,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await chromeRunning()) return;
    await sleep(500);
  }
  throw new Error(`Chrome started but its DevTools port ${PORT} never answered.`);
}

let cdp = null;
let page = null;
let justLaunched = false;

async function browser() {
  if (cdp && !cdp.closed) return cdp;
  let info = await versionInfo();
  if (!info) {
    await launchChrome();
    justLaunched = true;
    await sleep(3000);
    info = await versionInfo();
  }
  cdp = await CDP.connect(info.webSocketDebuggerUrl);
  page = null;
  return cdp;
}

const isFlow = (url) => /^https:\/\/(flow\.google\.com|labs\.google\/fx)/.test(url || "");

// The Flow tab: an existing one if open, else a new one.
export async function getPage() {
  const c = await browser();
  const { targetInfos } = await c.send("Target.getTargets");
  if (page) {
    const still = targetInfos.find((t) => t.targetId === page.targetId);
    if (still && isFlow(still.url)) return page;
  }
  let target = targetInfos.find((t) => t.type === "page" && isFlow(t.url));
  if (!target) {
    const { targetId } = await c.send("Target.createTarget", { url: FLOW_URL });
    target = { targetId };
    await sleep(4000);
  }
  const { sessionId } = await c.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  page = new FlowPage(c, sessionId, target.targetId);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("DOM.enable");
  // A freshly started Chrome opens on screen. Park it right away once this profile has been used with Flow
  // (state.json is written after the first project); on the very first run it stays visible for signing in.
  if (justLaunched) {
    justLaunched = false;
    if (HIDDEN && existsSync(join(HOME, "state.json"))) await hideWindow(page).catch(() => {});
  }
  return page;
}

export async function navigate(p, url) {
  const loaded = p.cdp.waitFor("Page.loadEventFired", (_, m) => m.sessionId === p.sid, 45_000).catch(() => {});
  await p.send("Page.navigate", { url });
  await loaded;
  await sleep(1500);
}

export async function setDownloads(dir = DOWNLOAD_DIR) {
  const c = await browser();
  mkdirSync(dir, { recursive: true });
  await c.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir, eventsEnabled: true });
  return c;
}

// Background mode (default): the window is parked far off-screen. It is not minimised, because a minimised window
// draws nothing and clicks stall; off-screen it keeps drawing (document stays "visible"). Chrome clamps the position
// to about -13107. flow_open, or a page that needs signing in, brings it back. FLOW_BRIDGE_SHOW=1 keeps it on screen.
// Headless mode is not used: Google may treat a headless browser as automated and refuse to generate.
export const HIDDEN = process.env.FLOW_BRIDGE_SHOW !== "1";
const OFF_SCREEN = -13000;

const windowOf = (p) => p.cdp.send("Browser.getWindowForTarget", { targetId: p.targetId });

export async function hideWindow(p) {
  const { windowId, bounds } = await windowOf(p);
  if (bounds.windowState !== "normal") {
    await p.cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await sleep(800);
  }
  if (bounds.windowState !== "normal" || bounds.left > OFF_SCREEN / 2) {
    await p.cdp.send("Browser.setWindowBounds", { windowId, bounds: { left: OFF_SCREEN, top: OFF_SCREEN, width: 1600, height: 1000 } });
    await sleep(300);
  }
}

export async function showWindow(p) {
  const { windowId, bounds } = await windowOf(p);
  if (bounds.windowState !== "normal") {
    await p.cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await sleep(500);
  }
  await p.cdp.send("Browser.setWindowBounds", { windowId, bounds: { left: 80, top: 60, width: 1400, height: 900 } });
  await p.send("Page.bringToFront");
}

// Before any job: park the window off-screen in background mode; otherwise just make sure it is not minimised
// (behind other windows is fine).
export async function ensureRendering(p) {
  if (HIDDEN) return hideWindow(p);
  const { windowId, bounds } = await windowOf(p);
  if (bounds.windowState === "minimized") {
    await p.cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await sleep(1500);
  }
}
