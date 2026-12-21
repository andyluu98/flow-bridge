// Drives Google Flow's own composer to make images: settings, reference uploads, prompt, Start, wait, download.
// Selectors follow Flow's English UI (the tab is always loaded with ?hl=en).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { DOWNLOAD_DIR, FLOW_URL, HOME, OUTPUT_DIR, ensureRendering, getPage, navigate, setDownloads, showWindow } from "./chrome.js";
import { sleep } from "./page.js";
import { cleanDownloadedMedia, updateChromeDownload } from "./watermark.js";

const IMAGE_TIMEOUT_MS = 4 * 60_000;
const VIDEO_TIMEOUT_MS = 12 * 60_000;
const STATE_FILE = join(HOME, "state.json");
const TILE = "flow-grid-tile-container";

const loadState = () => {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
};
const saveState = (s) => {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify({ ...loadState(), ...s }, null, 2));
};

const withEn = (url) => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};

// ---------- session ----------

export async function status() {
  const p = await getPage();
  const url = await p.url();
  const signedIn = !/\/about|accounts\.google\.com/.test(url);
  const inProject = /\/project\//.test(url);
  const out = { url, signedIn, inProject, project: loadState().projectUrl };
  if (signedIn) {
    out.account = await p.eval(`(document.querySelector('[aria-label^="Google Account:"]')?.getAttribute("aria-label")||"").replace(/^Google Account:\\s*/,"")`).catch(() => "");
    out.composer = await p.eval(`window.__fb.first({role:"button",name:"Settings trigger"},false)?.name || ""`).catch(() => "");
  }
  if (!signedIn) {
    // Signing in is the one step that needs the window on screen.
    await showWindow(p).catch(() => {});
    out.hint = "Chưa đăng nhập: cửa sổ Chrome của flow-bridge đã hiện lên, đăng nhập Google ở đó rồi thử lại. Lần tạo ảnh/video sau cửa sổ tự ẩn.";
  }
  return out;
}

async function closeWhatsNew(p) {
  if (!(await p.count({ css: "flow-change-log-modal", visible: false }))) return;
  for (let i = 0; i < 15; i++) {
    const start = await p.query({ role: "button", name: "Get started", exact: true, within: "flow-change-log-modal" }, false);
    if (start && !start.disabled) {
      await p.clickAt(start.x, start.y);
      break;
    }
    // The slides live in an iframe; a key press on the dialog pages through them.
    await p.key("ArrowRight").catch(() => {});
    await sleep(500);
  }
  await sleep(800);
}

async function dismiss(p) {
  await closeWhatsNew(p);
  await p.key("Escape");
  const backdrop = await p.query({ css: ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing" }, false);
  if (backdrop) await p.clickAt(5, 5);
  const closePanel = await p.query({ role: "button", name: "Close account panel" }, false);
  if (closePanel) await p.clickAt(closePanel.x, closePanel.y);
  await sleep(300);
}

async function ensureProject(p) {
  let url = await p.url();
  if (/\/about|accounts\.google\.com/.test(url)) {
    await showWindow(p).catch(() => {});
    throw new Error("Chưa đăng nhập Flow: cửa sổ Chrome của flow-bridge đã hiện lên, đăng nhập Google một lần ở đó rồi chạy lại.");
  }
  const saved = loadState().projectUrl;
  if (!/\/project\/[0-9a-f-]{36}/.test(url)) {
    if (saved) await navigate(p, withEn(saved));
    else {
      if (!/flow\.google\.com\/?(\?|$)/.test(url)) await navigate(p, FLOW_URL);
      // Home tabs read "spark Quick Flows" | "grid_view Projects" (icon ligature + label).
      if (!(await p.tryClick({ role: "tab", name: "Projects$", regex: true }, 1500))) await p.tryClick({ role: "button", name: "Projects$", regex: true }, 3000);
      await sleep(1200);
      await p.click({ role: "button", name: "New project$", regex: true }, { timeoutMs: 10_000, label: 'nút "New project"' });
      const ok = await p.waitUntil(async () => /\/project\//.test(await p.url()), 30_000, 500);
      if (!ok) throw new Error('Đã bấm "New project" nhưng Flow không mở dự án mới.');
      await sleep(2500);
    }
    url = await p.url();
  }
  // A second signed-in Google account lives under /u/<n>/ (e.g. https://flow.google.com/u/1/project/<id>).
  const root = url.match(/^https:\/\/[^/]+(?:\/u\/\d+)?\/project\/[0-9a-f-]{36}/)?.[0];
  if (root) {
    if (new URL(url).pathname !== new URL(root).pathname) await navigate(p, withEn(root));
    saveState({ projectUrl: root });
  }
  if (!/^en\b/i.test(await p.eval("document.documentElement.lang || ''"))) {
    await navigate(p, withEn(await p.url()));
  }
  await dismiss(p);
}

// ---------- composer ----------

const agentPanelClose = { role: "button", name: "Close", exact: true, within: "flow-agent-panel" };
const agentToggle = { role: "button", name: "^(Flow )?Agent$", regex: true };

async function useDirectMode(p, command = "image") {
  if (await p.isVisible(agentPanelClose)) {
    await p.click(agentPanelClose);
    await sleep(800);
  }
  const toggle = await p.query(agentToggle, false);
  if (toggle) {
    if (toggle.pressed === "true") {
      await p.click(agentToggle);
      await sleep(1000);
    }
    return "classic";
  }
  // Agent-first layout: pick the /image command in the prompt box.
  if (await p.isVisible({ role: "button", name: "Remove command" })) {
    const chip = await p.eval(`window.__fb.norm(document.querySelector(".direct-command-chip")?.innerText || "")`);
    if (new RegExp(command, "i").test(chip)) return "agent-first";
    await p.click({ role: "button", name: "Remove command" });
    await sleep(400);
  }
  await clearPrompt(p);
  await p.insertText("/");
  await p.click({ role: "option", name: `^/${command}\\b`, regex: true, within: '[role="listbox"]' }, { label: `lệnh /${command}` });
  await sleep(600);
  return "agent-first";
}

const composer = { css: "flow-project-page flow-prompt-box .ProseMirror" };

async function clearPrompt(p) {
  const clear = await p.query({ role: "button", name: "Clear prompt" }, false);
  if (clear) {
    await p.clickAt(clear.x, clear.y);
    await sleep(300);
  }
  await p.click(composer, { label: "ô nhập prompt" });
  await p.selectAll();
  await p.key("Backspace");
}

async function typePrompt(p, prompt) {
  await clearPrompt(p);
  await p.click(composer, { label: "ô nhập prompt" });
  // Enter submits in Flow, so the prompt goes in as one line.
  await p.insertText(prompt.replace(/\s*\n+\s*/g, " ").trim());
  await sleep(500);
}

async function openSettings(p) {
  const isOpen = () => p.query({ css: ".cdk-overlay-pane", within: null, hasText: "x1" }, false);
  for (let i = 0; i < 3; i++) {
    if ((await p.isVisible({ role: "radio", name: "^x[1-4]$", regex: true })) || (await isOpen())) return;
    await p.click({ role: "button", name: "Settings trigger" }, { label: "nút cài đặt tạo ảnh" });
    if (await p.waitFor({ role: "radio", name: "^x[1-4]$", regex: true }, 3000)) return;
  }
  throw new Error("Không mở được bảng cài đặt tạo ảnh của Flow.");
}

async function pickRadio(p, name, { regex = false, optional = false } = {}) {
  const spec = { role: "radio", name, exact: !regex, regex };
  const el = await p.query(spec, false);
  if (!el) {
    if (optional) return false;
    throw new Error(`Flow không có lựa chọn "${name}" ở chế độ hiện tại.`);
  }
  if (el.checked !== "true") {
    await p.click(spec);
    await sleep(500);
  }
  return true;
}

// Highest numbered Nano Banana that is not a Lite model.
export function newestNanoBanana(names) {
  const ver = (n) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = ver(n);
    if (!v || /\blite\b/i.test(n)) return;
    if (best < 0) return void (best = i);
    const b = ver(names[best]);
    for (let k = 0; k < Math.max(v.length, b.length); k++) {
      if ((v[k] ?? 0) !== (b[k] ?? 0)) {
        if ((v[k] ?? 0) > (b[k] ?? 0)) best = i;
        return;
      }
    }
  });
  return best;
}

let lastLatest = "";

async function pickModel(p, model, nanoBanana = true) {
  const btn = { role: "button", name: "Select model family" };
  const shown = await p.query(btn, false);
  if (!shown) return; // fixed model for this shape
  const latest = nanoBanana && (!model || model === "latest");
  if (!latest && shown.name.toLowerCase().includes(model.toLowerCase())) return;
  // Opening the menu just to confirm the newest costs ~10 s; trust the last pick made in this process.
  if (latest && lastLatest && shown.name.includes(lastLatest)) return;
  await p.click(btn);
  await p.waitFor({ role: "menuitem" }, 5000);
  const names = await p.names({ role: "menuitem" });
  const idx = latest ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
  if (latest && idx >= 0) lastLatest = names[idx];
  if (idx < 0 || (latest && shown.name.includes(names[idx]))) {
    await p.key("Escape");
    if (idx < 0 && !latest) throw new Error(`Không có model "${model}". Flow đang có: ${names.join(", ")}`);
    return;
  }
  await p.click({ role: "menuitem", nth: idx });
  await sleep(700);
}

async function pickAspect(p, ratio) {
  const btn = { role: "button", name: "^Aspect ratio:", regex: true };
  const el = await p.query(btn, false);
  if (!el) return pickRadio(p, ratio, { optional: true });
  if (el.name.replace(/^Aspect ratio:\s*/, "").trim().startsWith(ratio)) return;
  await p.click(btn);
  const item = { role: "menuitemradio", name: `^${ratio.replace(":", "\\:")}(\\s|$)`, regex: true };
  if (!(await p.waitFor(item, 4000))) {
    const offered = await p.names({ role: "menuitemradio" });
    await p.key("Escape");
    throw new Error(`Flow không có tỉ lệ ${ratio}. Có: ${offered.join(", ")}`);
  }
  await p.click(item);
  await sleep(500);
}

async function closeSettings(p) {
  for (let i = 0; i < 3; i++) {
    if (!(await p.isVisible({ role: "radio", name: "^x[1-4]$", regex: true }))) return;
    await p.key("Escape");
    await sleep(400);
  }
}

const dbg = (...a) => process.env.FLOW_BRIDGE_DEBUG && console.error(new Date().toISOString().slice(11, 19), ...a);

async function applySettings(p, { type = "image", aspect_ratio, variants, model, resolution, framesMode }, layout) {
  await openSettings(p);
  dbg("settings open");
  if (layout === "classic") await pickRadio(p, type === "video" ? "Video" : "Image", { optional: type !== "video" });
  if (type === "video") await pickRadio(p, framesMode ? "Frames" : "Ingredients", { optional: true });
  dbg("type picked");
  if (type === "image") await pickModel(p, model);
  else if (model) await pickModel(p, model, false);
  dbg("model picked");
  if (aspect_ratio) {
    if (type === "image") await pickAspect(p, aspect_ratio);
    else await pickRadio(p, aspect_ratio, { optional: true });
  }
  if (type === "video" && resolution) await pickRadio(p, `^${resolution}`, { regex: true });
  dbg("aspect picked");
  await openSettings(p).catch(() => {});
  await pickRadio(p, `x${variants}`);
  dbg("variants picked");
  await sleep(400);
  const quote = await p.eval(`(() => { const a=[...document.querySelectorAll('a,[role="link"]')].map(e=>window.__fb.norm(e.innerText)).find(t=>/^\\d[\\d,]*\\s+credits?$/.test(t)); return a||""; })()`);
  await closeSettings(p);
  return quote ? Number(quote.replace(/[^\d]/g, "")) : undefined;
}

// ---------- uploads ----------

async function uploadFile(p, file, name) {
  if (!existsSync(file)) throw new Error(`Không thấy file ảnh: ${file}`);
  const staged = join(mkdtempSync(join(tmpdir(), "flow-bridge-")), name);
  copyFileSync(file, staged);
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  try {
    const chooser = p.cdp.waitFor("Page.fileChooserOpened", (_, m) => m.sessionId === p.sid, 15_000);
    chooser.catch(() => {});
    let clicked = false;
    for (let attempt = 0; attempt < 2 && !clicked; attempt++) {
      await dismiss(p);
      if (await p.isVisible({ role: "button", name: "Add media menu" })) {
        await p.click({ role: "button", name: "Add media menu" });
        clicked = await p.tryClick({ role: "menuitem", name: "Upload", exact: true }, 3000);
        if (clicked) break;
        await p.key("Escape");
      }
      await p.click({ role: "button", name: "Add ingredients to the prompt box" }, { label: "nút thêm ảnh tham chiếu" });
      clicked = await p.tryClick({ role: "button", name: "Upload media", exact: true }, 4000);
      if (!clicked) await p.key("Escape");
    }
    if (!clicked) throw new Error("Không tìm thấy nút tải ảnh lên của Flow.");
    const opened = await chooser.catch(() => null);
    if (!opened) throw new Error("Flow không mở hộp chọn file để tải ảnh mẫu lên.");
    const { backendNodeId } = opened;
    await p.send("DOM.setFileInputFiles", { files: [staged], backendNodeId });
  } finally {
    await p.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
  }
  const sel = `${TILE}[aria-label="${name.replace(/"/g, '\\"')}"]`;
  const done = await p.waitUntil(() => p.eval(`!!document.querySelector(${JSON.stringify(sel)} + " [data-media-id]") || !!document.querySelector(${JSON.stringify(sel)})?.querySelector("[data-media-id]")`), 90_000, 1000);
  if (!done) throw new Error(`Flow chưa xử lý xong ảnh tải lên "${name}" sau 90 giây.`);
  await sleep(800);
  if (await p.isVisible({ role: "button", name: "Upload media", exact: true })) await p.key("Escape");
}

async function attachAsset(p, assetName) {
  const list = { role: "listbox", name: "Asset list" };
  let opened = false;
  for (let i = 0; i < 3 && !opened; i++) {
    if (i) await p.key("Escape");
    await p.click({ role: "button", name: "Add ingredients to the prompt box" }, { label: "nút thêm ảnh tham chiếu" });
    opened = Boolean(await p.waitFor(list, 5000));
  }
  if (!opened) throw new Error(`Không mở được danh sách ảnh của Flow để gắn "${assetName}".`);
  const all = await p.query({ role: "tab", name: "All", exact: true }, false);
  if (all && all.selected !== "true") {
    await p.clickAt(all.x, all.y);
    await sleep(900);
  }
  const esc = assetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const option = { role: "option", name: `^${esc}`, regex: true, within: '[role="listbox"]' };
  if (!(await p.waitFor(option, 4000))) {
    for (const tab of ["Uploads", "Images"]) {
      if (await p.tryClick({ role: "tab", name: tab, exact: true }, 800)) {
        await sleep(1000);
        if (await p.waitFor(option, 2000)) break;
      }
    }
  }
  await p.click(option, { label: `ảnh "${assetName}" trong danh sách` });
  const add = await p.waitFor({ role: "button", name: "Add to prompt", exact: true }, 1500);
  if (add) await p.clickAt(add.x, add.y);
  await p.waitUntil(async () => !(await p.isVisible(list)), 10_000);
  await sleep(400);
}

// ---------- results ----------

const TILE_ID_JS = `(tile) => {
  if (tile.querySelector("flow-collection-tile")) return undefined;
  const m = tile.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
  const id = m && (m.getAttribute("data-media-id") || m.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0]);
  if (id) return id;
  const t = tile.getAttribute("aria-label");
  return t ? "title:" + t : undefined;
}`;

const tileSel = (id) =>
  id.startsWith("title:") ? `${TILE}[aria-label="${id.slice(6).replace(/"/g, '\\"')}"]` : `${TILE}:has([data-media-id="${id}"])`;

function mediaIds(p) {
  return p.eval(`[...document.querySelectorAll("${TILE}")].map(${TILE_ID_JS}).filter(Boolean)`);
}

async function scrollTop(p) {
  await p.eval(`document.querySelectorAll(".page-container").forEach(e => e.scrollTop = 0)`);
  await sleep(300);
}

async function gridState(p, before, kind = "image") {
  return p.eval(`(() => {
    const idOf = ${TILE_ID_JS};
    const seen = new Set(${JSON.stringify(before)});
    const fresh = [], busy = [];
    let errors = 0, reason = "";
    for (const t of document.querySelectorAll("${TILE}")) {
      const id = idOf(t);
      if (id && seen.has(id)) break;
      const label = t.getAttribute("aria-label") || "";
      if (label.startsWith("fb-")) continue;
      const err = t.querySelector("flow-error-tile");
      if (err) { errors++; reason = reason || window.__fb.norm((err.querySelector(".error-message-text")||err).innerText); continue; }
      const pct = (t.innerText.match(/\\d+%/) || [])[0];
      if (pct) { busy.push(pct); continue; }
      if (${JSON.stringify(kind)} === "image") {
        if (id && t.querySelector("flow-image-tile") && !id.startsWith("title:")) fresh.push(id);
      } else if (t.querySelector("flow-video-tile")) {
        // A new clip is titled with the prompt and has no thumbnail until it is really done.
        if (!t.querySelector('img[alt="Generated video thumbnail"], video')) { busy.push("…"); continue; }
        if (id) fresh.push(id);
      }
    }
    return { fresh: [...new Set(fresh)], busy, errors, reason };
  })()`);
}

async function waitForMedia(p, before, count, onProgress, kind = "image") {
  const timeout = kind === "video" ? VIDEO_TIMEOUT_MS : IMAGE_TIMEOUT_MS;
  const end = Date.now() + timeout;
  let triedRetry = false;
  let seen = "";
  while (Date.now() < end) {
    await sleep(2000);
    const s = await gridState(p, before, kind);
    if (s.fresh.length >= count) {
      const picked = s.fresh.slice(0, count);
      // Clips are tracked by title, which Flow may still rename right after finishing: take them once stable.
      if (!picked.some((id) => id.startsWith("title:")) || picked.join("|") === seen) return picked;
      seen = picked.join("|");
      continue;
    }
    onProgress?.(s.busy.length ? `Flow đang vẽ: ${s.busy.join(", ")}` : "Đang chờ Flow");
    if (s.errors && !s.busy.length) {
      if (/unusual activity|recaptcha/i.test(s.reason)) {
        throw new Error(`Flow chặn lượt này vì nghi là bot: "${s.reason}". Không trừ credit. Kiểm tra cửa sổ Chrome của flow-bridge không cài tiện ích can thiệp trang, rồi thử lại sau.`);
      }
      if (/polic|violat|prominent|safety|not allowed|guideline/i.test(s.reason)) {
        throw new Error(`Flow từ chối prompt này vì chính sách nội dung: "${s.reason}". Thử lại cũng không qua, cần đổi prompt hoặc ảnh mẫu.`);
      }
      if (s.fresh.length) return s.fresh;
      if (!triedRetry) {
        triedRetry = true;
        const ok = await retryErrorTile(p);
        if (ok) continue;
      }
      throw new Error(`Flow tạo ảnh thất bại: "${s.reason || "không rõ lý do"}". Không trừ credit.`);
    }
  }
  throw new Error(`Quá ${timeout / 60000} phút mà Flow chưa làm xong.`);
}

async function retryErrorTile(p) {
  const within = `${TILE}:has(flow-error-tile)`;
  const tile = await p.hover({ css: within });
  if (!tile) return false;
  await sleep(700);
  return p.tryClick({ role: "button", name: "Retry", exact: true, within }, 2000);
}

function sniffExt(file) {
  const h = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, h, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (h[0] === 0xff && h[1] === 0xd8) return ".jpg";
  if (h[0] === 0x89 && h.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (h.subarray(0, 4).toString("latin1") === "RIFF" && h.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (h.subarray(4, 8).toString("latin1") === "ftyp") return ".mp4";
  if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return ".webm";
  return ".bin";
}

function saveDownload(path, stem) {
  const snapshot = statSync(path, { bigint: true });
  const file = `${stem}${sniffExt(path)}`;
  copyFileSync(path, file);
  return { file, chromeDownload: { path, snapshot } };
}

async function waitDownloaded(before, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    await sleep(300);
    const fresh = readdirSync(DOWNLOAD_DIR).filter((f) => !before.has(f) && !f.endsWith(".crdownload"));
    for (const f of fresh) {
      const path = join(DOWNLOAD_DIR, f);
      const size = statSync(path).size;
      if (last?.path === path && last.size === size && size > 0) return path;
      last = { path, size };
    }
  }
  return null;
}

// Downloads one finished tile at original size with the tile's own Download button (mapped 2026-12-20: hover shows
// Favorite | Reuse prompt | Download | More options; Download saves "<title>_<id8>.png" straight away, about 1.6 MB
// for a 1:1 Nano Banana 3 image). Older layouts hide Download in "More options". Falls back to the picture itself.
async function downloadTile(p, id, stem) {
  const c = await setDownloads();
  const within = tileSel(id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = new Set(readdirSync(DOWNLOAD_DIR));
    const done = c.waitFor("Browser.downloadProgress", (e) => e.state === "completed" || e.state === "canceled", 120_000).catch(() => null);
    const tile = await p.hover({ css: within });
    if (!tile) break;
    await sleep(600);
    const direct = await p.waitFor({ role: "button", name: "Download", exact: true, within }, 3000);
    if (direct) {
      await p.clickAt(direct.x, direct.y);
      // Videos (and some images) open a size menu: "720p Original size" / "1K Original size" / upscales.
      const original = await p.waitFor({ role: "menuitem", name: "original", regex: true }, 2500);
      if (original) await p.clickAt(original.x, original.y);
    } else {
      const more = await p.waitFor({ role: "button", name: "More options", within }, 2000);
      if (more) await p.clickAt(more.x, more.y);
      else await p.clickAt(tile.x, tile.y, "right");
      const dl = await p.waitFor({ role: "menuitem", name: "Download", exact: true }, 6000);
      if (!dl) {
        await p.key("Escape");
        await sleep(1000);
        continue;
      }
      await p.clickAt(dl.x, dl.y);
      const original = await p.waitFor({ role: "menuitem", name: "original", regex: true }, 3000);
      if (original) await p.clickAt(original.x, original.y);
    }
    const ev = await done;
    const file = ev?.filePath && existsSync(ev.filePath) ? ev.filePath : await waitDownloaded(before, 5000);
    if (file) return saveDownload(file, stem);
  }
  // Fallback: fetch the picture the tile shows (may be smaller than the original).
  const data = await p.eval(`(async () => {
    const img = document.querySelector(${JSON.stringify(within + " img")});
    if (!img) return null;
    const r = await fetch(img.currentSrc || img.src, { credentials: "include" });
    const b = new Uint8Array(await r.arrayBuffer());
    let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  })()`, 120_000);
  if (!data) throw new Error(`Không tải được ảnh ${id} từ Flow.`);
  const tmp = `${stem}.tmp`;
  writeFileSync(tmp, Buffer.from(data, "base64"));
  const dest = `${stem}${sniffExt(tmp)}`;
  renameSync(tmp, dest);
  return { file: dest };
}

// ---------- main ----------

const slug = (s) =>
  (s || "anh")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .replace(/[^\w-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 50) || "anh";

const pad = (n) => String(n).padStart(2, "0");

function outStem(name) {
  const now = new Date();
  const dir = join(OUTPUT_DIR, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_${slug(name)}`);
}

// Remembers which Flow media each saved file came from, so later edits (background removal) can find it again.
const INDEX_FILE = join(HOME, "media-index.json");
function remember(entries) {
  let idx = {};
  try {
    idx = JSON.parse(readFileSync(INDEX_FILE, "utf8"));
  } catch {}
  for (const e of entries) idx[e.file.toLowerCase()] = { id: e.id, project: loadState().projectUrl };
  writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 1));
}
function lookup(file) {
  try {
    return JSON.parse(readFileSync(INDEX_FILE, "utf8"))[file.toLowerCase()];
  } catch {
    return undefined;
  }
}

// Start / End frame pickers attach on click (no "Add to prompt").
async function attachFrame(p, which, assetName) {
  const list = { role: "listbox", name: "Asset list" };
  await p.click({ role: "button", name: which, exact: true }, { label: `ô khung hình ${which}` });
  if (!(await p.waitFor(list, 6000))) throw new Error(`Không mở được danh sách ảnh cho khung ${which}.`);
  const esc = assetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await p.click({ role: "option", name: `^${esc}`, regex: true, within: '[role="listbox"]' }, { label: `ảnh "${assetName}"` });
  const add = await p.waitFor({ role: "button", name: "Add to prompt", exact: true }, 1200);
  if (add) await p.clickAt(add.x, add.y);
  await p.waitUntil(async () => !(await p.isVisible(list)), 10_000);
  await sleep(400);
}

async function generate(params, onProgress = () => {}) {
  const { type = "image", prompt, references = [], start_frame, end_frame, aspect_ratio, variants = 1, model, resolution, name, max_credits, jobId = Date.now().toString(36) } = params;
  if (!prompt?.trim()) throw new Error("Thiếu prompt.");
  const framesMode = type === "video" && Boolean(start_frame || end_frame);
  const p = await getPage();
  await ensureRendering(p);
  onProgress("Mở dự án Flow");
  await ensureProject(p);
  await scrollTop(p);
  const command = type === "image" ? "image" : framesMode ? "animate" : "video";
  let layout = await useDirectMode(p, command);

  const files = [...references.map((f, i) => [f, `ref${i + 1}`])];
  if (start_frame) files.push([start_frame, "start"]);
  if (end_frame) files.push([end_frame, "end"]);
  const assets = {};
  for (const [i, [file, label]] of files.entries()) {
    onProgress(`Tải ảnh ${i + 1}/${files.length} lên Flow`);
    assets[label] = `fb-${jobId}-${label}${extname(file).toLowerCase() || ".png"}`;
    await uploadFile(p, file, assets[label]);
  }
  if (layout === "agent-first" && files.length) layout = await useDirectMode(p, command);

  onProgress("Chỉnh cài đặt");
  const credits = await applySettings(p, { type, aspect_ratio, variants, model, resolution, framesMode }, layout);
  if (max_credits !== undefined && credits !== undefined && credits > max_credits) {
    throw new Error(`Flow báo lượt này tốn ${credits} credit, vượt mức cho phép ${max_credits}. Chưa tạo gì. Tăng max_credits hoặc chọn 360p, ít bản hơn.`);
  }

  if (start_frame) await attachFrame(p, "Start", assets.start);
  if (end_frame) await attachFrame(p, "End", assets.end);
  if (framesMode && references.length) onProgress("Flow không cho dùng khung đầu/cuối cùng lúc với ảnh tham chiếu, bỏ qua ảnh tham chiếu");
  else
    for (const [i] of references.entries()) {
      onProgress(`Gắn ảnh mẫu ${i + 1}/${references.length} vào prompt`);
      await attachAsset(p, assets[`ref${i + 1}`]);
    }

  onProgress("Nhập prompt");
  await typePrompt(p, prompt);
  await scrollTop(p);
  const before = await mediaIds(p);
  const start = await p.query({ role: "button", name: "Start generation" }, false);
  if (!start || start.disabled) throw new Error("Nút Start generation của Flow đang tắt: prompt hoặc ảnh chưa được nhận.");
  await p.click({ role: "button", name: "Start generation" });
  onProgress(type === "video" ? "Flow đang dựng clip" : "Flow đang vẽ");

  const ids = await waitForMedia(p, before, variants, onProgress, type);

  const base = outStem(name || prompt);
  const size = type === "image" ? params.download_size || "1K" : "1K";
  const saved = [];
  for (const [i, id] of ids.entries()) {
    onProgress(`Tải ${type === "video" ? "clip" : "ảnh"} ${i + 1}/${ids.length} về máy${size === "1K" ? "" : ` (bản ${size})`}`);
    await sleep(1200);
    const stem = ids.length > 1 ? `${base}_${i + 1}` : base;
    const download = size === "1K" ? await downloadTile(p, id, stem) : await downloadUpscaled(p, id, stem, size);
    saved.push({ id, ...download });
  }
  remember(saved);
  await scrollTop(p);
  const result = await finishDownloads(p, saved, type, params.remove_watermark, onProgress);
  if (result.watermark) {
    const cleaned = saved.flatMap(({ id }, i) => result.watermark[i].status === "cleaned" ? [{ id, file: result.files[i] }] : []);
    if (cleaned.length) remember(cleaned);
  }
  return { ...result, credits, layout };
}

async function finishDownloads(p, downloads, type, removeWatermark, onProgress) {
  // On by default: every download gets its visible Flow logo cleaned. remove_watermark: false or
  // FLOW_BRIDGE_REMOVE_WATERMARK=0 keeps the file as downloaded.
  if (!(removeWatermark ?? process.env.FLOW_BRIDGE_REMOVE_WATERMARK !== "0")) {
    return { files: downloads.map(({ file }) => file) };
  }
  const watermark = [];
  for (const [i, { file, chromeDownload }] of downloads.entries()) {
    onProgress(`Kiểm tra và xử lý logo ${i + 1}/${downloads.length}`);
    const result = await cleanDownloadedMedia(p.cdp, file, type);
    if (result.status === "cleaned" && chromeDownload) {
      Object.assign(result, await updateChromeDownload(chromeDownload, result.file));
    }
    watermark.push(result);
  }
  return { files: watermark.map(result => result.file), watermark };
}

// 2K / 4K come from the editor's Download menu (the grid tile's Download gives the original size).
async function downloadUpscaled(p, id, stem, size) {
  await openEditor(p, id);
  try {
    return await downloadEditorMedia(p, stem, size);
  } finally {
    await p.tryClick({ role: "button", name: "Back button to go to previous page" }, 3000);
    await sleep(1500);
  }
}

export const generateImage = (params, onProgress) => generate({ ...params, type: "image" }, onProgress);
export const generateVideo = (params, onProgress) => generate({ ...params, type: "video" }, onProgress);

// ---------- background removal (Flow's own editor: Select -> Extract -> Remove background -> Done) ----------

async function openEditor(p, id) {
  const within = tileSel(id);
  await scrollTop(p);
  const tile = await p.query({ css: within }, true);
  if (!tile) throw new Error("Không thấy ảnh này trong dự án Flow hiện tại.");
  await p.click({ css: `${within} img` }, { label: "ảnh cần sửa" });
  const ok = await p.waitUntil(async () => /\/edit\//.test(await p.url()), 15_000, 400);
  if (!ok) throw new Error("Không mở được trình sửa ảnh của Flow.");
  await sleep(1500);
}

async function imageBox(p) {
  // The editor draws the picture on a stage <canvas>, fitted ("contain") and centred. Its aspect comes from the
  // selected history thumbnail (the first, larger one in the top rail).
  return p.eval(`(() => {
    const c = [...document.querySelectorAll("canvas")].filter(window.__fb.visible).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (!c) return null;
    const r = c.getBoundingClientRect();
    const t = document.querySelector("img.thumbnail-image");
    const ar = t && t.naturalWidth ? t.naturalWidth / t.naturalHeight : 1;
    let w = r.width, h = w / ar;
    if (h > r.height) { h = r.height; w = h * ar; }
    return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
  })()`);
}

const EDITOR_BUTTONS = new Set(["Edit", "Extract", "Color", "Remove", "Close", "Select", "Crop", "Done", "Done editing", "Animate", "Save to projects", "Download", "Add ingredients to the prompt box", "Settings trigger", "Start generation", "Expand prompt"]);

// The selection's label (e.g. "Hair", "Mug") shows as a button next to the editor tools.
async function selectionLabel(p, baseline) {
  const names = await p.names({ role: "button" });
  return names.find((n) => !baseline.has(n) && !EDITOR_BUTTONS.has(n) && !/NB\d|^Remove background|^Extract/.test(n)) || "";
}

// A picture made by flow-bridge is reused from the project; any other file is uploaded first.
async function resolveMedia(p, { image, media_id }, onProgress) {
  let id = media_id;
  if (!id && image) {
    const hit = lookup(image);
    if (hit) id = hit.id;
    else {
      onProgress("Ảnh chưa có trong Flow, tải lên trước");
      const assetName = `fb-${Date.now().toString(36)}-src${extname(image).toLowerCase() || ".png"}`;
      await uploadFile(p, image, assetName);
      id = `title:${assetName}`;
      const real = await p.eval(`document.querySelector(${JSON.stringify(tileSel(id))})?.querySelector("[data-media-id]")?.getAttribute("data-media-id")`);
      if (real) id = real;
    }
  }
  if (!id) throw new Error("Cần image (đường dẫn ảnh) hoặc media_id.");
  return id;
}

// While Flow works the stage shows a percentage; when the new version is ready the stage pills (Edit, Animate) return.
// The address sometimes changes to the new version and sometimes not, so it is not used as the signal.
// A refusal shows as a "Failed" card in the editor's history rail. Older cards may already be there, so only a
// count above the one taken before Start (refusalCount) means this request was refused.
const REFUSAL = /You've reached your usage limit[^\n]*|unusual activity[^\n]*/gi;
const refusalCount = async (p) => ((await p.eval("document.body.innerText")).match(REFUSAL) || []).length;

async function waitEditorDone(p, what, refusalsBefore = 0) {
  const t0 = Date.now();
  let quiet = 0;
  let sawBusy = false;
  let refused = "";
  // The percentage flickers on and off while Flow works, so wait for a long quiet spell after it was seen.
  const grew = await p.waitUntil(async () => {
    const body = await p.eval("document.body.innerText");
    const refusals = body.match(REFUSAL) || [];
    if (refusals.length > refusalsBefore) {
      refused = refusals[0];
      return true;
    }
    const busy = /\b\d{1,3}%/.test(body);
    if (busy) sawBusy = true;
    const ready = !busy && (await p.isVisible({ role: "button", name: "Download media" })) && (await p.isVisible({ role: "button", name: "Animate", exact: true }));
    quiet = ready ? quiet + 1 : 0;
    return quiet >= 6 && (sawBusy || Date.now() - t0 > 45_000);
  }, 240_000, 1000);
  if (refused) throw new Error(`Flow từ chối: ${refused.trim()}`);
  if (!grew) throw new Error(`Flow chưa ${what} xong sau 4 phút.`);
}

export async function removeBackground({ image, media_id, target, point, name, remove_watermark }, onProgress = () => {}) {
  const p = await getPage();
  await ensureRendering(p);
  onProgress("Mở dự án Flow");
  await ensureProject(p);
  const id = await resolveMedia(p, { image, media_id }, onProgress);

  onProgress("Mở trình sửa ảnh");
  await openEditor(p, id);
  const baseline = new Set(await p.names({ role: "button" }));
  await p.click({ role: "button", name: "Select", exact: true }, { label: "công cụ Select" });
  // Flow first finds the segments of the picture.
  await sleep(1500);
  await p.waitUntil(async () => !/Finding segments/i.test(await p.eval("document.body.innerText")), 30_000, 500);

  const box = await imageBox(p);
  if (!box) throw new Error("Không xác định được vị trí ảnh trong trình sửa.");
  const at = ([fx, fy]) => p.clickAt(box.x + box.w * fx, box.y + box.h * fy);
  let label = "";
  if (point) {
    await at(point);
    await sleep(1200);
    label = await selectionLabel(p, baseline);
  } else {
    // Probe a grid of points, centre first, until a segment whose label matches target (or any, if no target).
    const want = target ? new RegExp(target.split(/[,\s]+/).filter(Boolean).join("|"), "i") : null;
    const pts = [[0.5, 0.5], [0.5, 0.62], [0.5, 0.38], [0.4, 0.5], [0.6, 0.5], [0.5, 0.75], [0.35, 0.65], [0.65, 0.65], [0.5, 0.25], [0.3, 0.4], [0.7, 0.4], [0.5, 0.85]];
    let first = null;
    for (const pt of pts) {
      await at(pt);
      await sleep(1100);
      label = await selectionLabel(p, baseline);
      if (label && !first) first = { pt, label };
      if (label && (!want || want.test(label))) break;
      label = "";
    }
    if (!label && first) {
      await at(first.pt);
      await sleep(1100);
      label = first.label;
    }
  }
  if (!label) throw new Error("Flow không chọn được vật thể nào trong ảnh. Thử truyền point [x, y] (tỉ lệ 0 đến 1).");
  onProgress(`Đã chọn: ${label}. Đang tách nền`);
  await p.click({ role: "button", name: "Extract", exact: true }, { label: "nút Extract" });
  await p.click({ role: "button", name: "^Remove background", regex: true }, { label: "Remove background" });
  const refusalsBefore = await refusalCount(p);
  await p.click({ role: "button", name: "Done", exact: true }, { label: "nút Done" });
  await waitEditorDone(p, "tách nền", refusalsBefore);
  await sleep(2500);

  onProgress("Tải ảnh tách nền về máy");
  const download = await downloadEditorMedia(p, outStem(name || `${label}-tach-nen`));
  await p.tryClick({ role: "button", name: "Back button to go to previous page" }, 3000);
  await sleep(1500);
  return { ...(await finishDownloads(p, [download], "image", remove_watermark, onProgress)), selected: label };
}

export async function downloadEditorImage(p, name, size) {
  return (await downloadEditorMedia(p, outStem(name), size)).file;
}

// The editor's "Download media" menu (mapped 2026-12-21): "1K Original size (1K)" | "2K Upscaled" | "4K Upscaled"
// (4K is greyed out with an "Upgrade" button on lower plans). Upscales are made on click, so they take longer.
// Plans differ: a higher plan's menu reads "2K Original size (2K)" | "4K Upscaled" | "8K Upscaled". Right after a new
// version is drawn the menu can still list the old sizes, so a missing size is retried before giving up.
async function downloadEditorMedia(p, stem, size = "1K") {
  const sizeRe = new RegExp(`^${size}\\b`, "i");
  const c = await setDownloads();
  let seen = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = new Set(readdirSync(DOWNLOAD_DIR));
    const done = c.waitFor("Browser.downloadProgress", (e) => e.state === "completed" || e.state === "canceled", 180_000).catch(() => null);
    await p.click({ role: "button", name: "Download media" }, { label: "nút Download" });
    const menu = await p.waitFor({ role: "menuitem" }, 6000);
    await sleep(500);
    seen = menu ? await p.names({ role: "menuitem" }) : [];
    // 1K asks for the original, whatever size the plan gives it.
    const pick = seen.find((n) => sizeRe.test(n)) || (/^1K$/i.test(size) ? seen.find((n) => /original/i.test(n)) : undefined);
    if (menu && !pick) {
      await p.key("Escape");
      await sleep(3000);
      continue;
    }
    if (pick) {
      const item = await p.query({ role: "menuitem", name: pick, exact: true }, false);
      if (item?.disabled) {
        await p.key("Escape");
        throw new Error(`Gói Flow hiện tại không cho tải bản ${size}. Chọn kích thước khác (menu có: ${seen.join(" | ")}).`);
      }
      if (item) await p.clickAt(item.x, item.y);
    }
    const ev = await Promise.race([done, sleep(pick ? 180_000 : 8000).then(() => null)]);
    const file = ev?.filePath && existsSync(ev.filePath) ? ev.filePath : await waitDownloaded(before, 3000);
    if (file) return saveDownload(file, stem);
    await p.key("Escape");
    await sleep(1000);
  }
  if (seen.length && !seen.some((n) => sizeRe.test(n))) throw new Error(`Menu tải của Flow không có mục ${size} (menu có: ${seen.join(" | ")}).`);
  throw new Error("Flow đã xử lý xong nhưng không tải được file về.");
}

// ---------- edit an existing picture in place (Flow's editor: Edit -> "What do you want to change?") ----------
// Unlike the composer, which treats uploads as ingredients and draws a new scene, the editor redraws the same
// picture, so composition, camera and shapes stay put. Used to render 3D models / sketches into photos.

export async function editImage({ image, media_id, prompt, name, download_size = "1K", remove_watermark }, onProgress = () => {}) {
  if (!prompt?.trim()) throw new Error("Thiếu prompt.");
  const p = await getPage();
  await ensureRendering(p);
  onProgress("Mở dự án Flow");
  await ensureProject(p);
  const id = await resolveMedia(p, { image, media_id }, onProgress);

  onProgress("Mở trình sửa ảnh");
  await openEditor(p, id);
  let download;
  try {
    await p.click({ role: "button", name: "Edit", exact: true }, { label: "nút Edit" });
    const box = { role: "textbox", name: "What do you want to change?" };
    await p.click(box, { label: "ô nhập yêu cầu sửa ảnh" });
    await sleep(300);
    await p.insertText(prompt.replace(/\s*\n+\s*/g, " ").trim());
    await sleep(600);
    const start = await p.query({ role: "button", name: "Start generation" }, false);
    if (!start || start.disabled) throw new Error("Nút Start generation của trình sửa đang tắt: prompt chưa được nhận.");
    const refusalsBefore = await refusalCount(p);
    await p.clickAt(start.x, start.y);
    onProgress("Flow đang vẽ lại ảnh");
    await waitEditorDone(p, "vẽ lại ảnh", refusalsBefore);
    await sleep(2000);

    onProgress(download_size === "1K" ? "Tải ảnh về máy" : `Tải bản ${download_size} về máy`);
    download = await downloadEditorMedia(p, outStem(name || prompt), download_size);
  } finally {
    await p.tryClick({ role: "button", name: "Back button to go to previous page" }, 3000);
    await sleep(1500);
  }
  return finishDownloads(p, [download], "image", remove_watermark, onProgress);
}
