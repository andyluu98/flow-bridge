import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, lstat, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";

const EXTENSION_ID = "odmhgbfkeficojickcohppoiiemgaiog";
const LIBRARIES = ["mediabunny.js", "LocalGeminiWatermarkRemover.js", "VideoWatermarkRemover.js"];
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const mediaType = file => {
  const ext = extname(file).toLowerCase();
  return ext === ".mp4" ? "video/mp4" : IMAGE_TYPES[ext];
};
const MAX_BYTES = 256 * 1024 * 1024;
const PAGE = `<!doctype html><meta charset="utf-8">${[...LIBRARIES, "processor.js"]
  .map(name => `<script defer src="${name}"></script>`).join("")}`;

async function loadLibraries() {
  const configured = process.env.FLOW_BRIDGE_WATERMARK_EXTENSION;
  const readLibraries = dir => Promise.all(LIBRARIES.map(name => readFile(join(dir, "lib", name))));
  if (configured) {
    try {
      return await readLibraries(configured);
    } catch {
      throw new Error("FLOW_BRIDGE_WATERMARK_EXTENSION cần trỏ tới thư mục phiên bản của FlowZero có đủ thư viện.");
    }
  }
  if (process.env.LOCALAPPDATA) {
    const userData = join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data");
    const profiles = await readdir(userData).catch(() => []);
    const installs = await Promise.all(profiles.filter(name => /^(Default|Profile \d+)$/.test(name)).map(async name => {
      const root = join(userData, name, "Extensions", EXTENSION_ID);
      const versions = await readdir(root).catch(() => []);
      return versions.filter(version => /^\d+(?:\.\d+)+_\d+$/.test(version)).map(version => ({ root, version }));
    }));
    const newest = installs.flat().sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
    for (const { root, version } of newest) {
      const libraries = await readLibraries(join(root, version)).catch(() => null);
      if (libraries) return libraries;
    }
  }
  throw new Error("Không tìm thấy FlowZero. Đặt FLOW_BRIDGE_WATERMARK_EXTENSION tới thư mục phiên bản đã cài.");
}

async function serveMedia(file, inputType, outputType, temp, assets) {
  const input = await stat(file);
  if (!input.isFile() || input.size < 1 || input.size > MAX_BYTES) throw new Error("Tệp đầu vào rỗng hoặc vượt 256 MiB.");
  const prefix = `/${randomUUID()}/`;
  let received = false;
  let uploadStarted = false;
  const server = createServer(async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
      if (req.headers.host !== `127.0.0.1:${server.address()?.port}` || !req.url?.startsWith(prefix)) {
        res.writeHead(404).end();
        return;
      }
      const route = req.url.slice(prefix.length);
      if (req.method === "GET" && route === "") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE);
      } else if (req.method === "GET" && assets.has(route)) {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(assets.get(route));
      } else if (req.method === "GET" && route === "input") {
        res.writeHead(200, { "Content-Type": inputType, "Content-Length": input.size });
        await pipeline(createReadStream(file), res);
      } else if (req.method === "POST" && route === "output") {
        const size = Number(req.headers["content-length"]);
        if (uploadStarted || req.headers["content-type"] !== outputType || !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES) {
          res.writeHead(400).end();
          return;
        }
        uploadStarted = true;
        await pipeline(req, createWriteStream(temp, { flags: "wx" }));
        received = (await stat(temp)).size === size;
        res.writeHead(received ? 204 : 400).end();
      } else {
        res.writeHead(404).end();
      }
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, url: `http://127.0.0.1:${server.address().port}${prefix}`, received: () => received };
}

export async function cleanDownloadedMedia(cdp, file, type) {
  const original = { file, original_file: file, status: "skipped" };
  const ext = extname(file);
  const isVideo = type === "video";
  const inputType = isVideo ? (ext.toLowerCase() === ".mp4" && "video/mp4") : IMAGE_TYPES[ext.toLowerCase()];
  if (!inputType) return { ...original, reason: "Định dạng không hỗ trợ xử lý watermark." };
  const outputType = inputType;
  const dest = `${file.slice(0, -ext.length)}_clean${ext}`;
  const temp = `${dest}.${randomUUID()}.tmp`;
  let session;
  let browserContextId;
  try {
    const libraries = await loadLibraries();
    const script = await readFile(new URL("./watermark-page.js", import.meta.url));
    const assets = new Map(LIBRARIES.map((name, i) => [name, libraries[i]]));
    assets.set("processor.js", script);
    session = await serveMedia(file, inputType, outputType, temp, assets);
    ({ browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true }));
    const { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank", browserContextId, background: true, hidden: true,
    });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    const loaded = cdp.waitFor("Page.loadEventFired", (_, event) => event.sessionId === sessionId, 15_000).catch(() => null);
    const navigation = await cdp.send("Page.navigate", { url: session.url }, sessionId, 15_000);
    if (navigation.errorText || !(await loaded)) throw new Error("Không mở được trang xử lý watermark trong Chrome.");
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
      expression: `processFlowWatermark(${JSON.stringify(type)})`, awaitPromise: true, returnByValue: true,
    }, sessionId, isVideo ? 300_000 : 60_000);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split("\n")[0] || "Lỗi xử lý media trong Chrome.");
    if (result?.value === false) return { ...original, reason: "Không xác nhận được logo tại vị trí dự kiến." };
    if (result?.value !== true || !session.received()) throw new Error("Chrome không xuất được tệp đã xử lý.");
    await link(temp, dest);
    return { file: dest, original_file: file, status: "cleaned" };
  } catch (error) {
    const reason = error.code === "EEXIST" ? "Bản đã xử lý trùng tên với tệp đang có." : error.message;
    return { ...original, status: "failed", reason };
  } finally {
    if (browserContextId) await cdp.send("Target.disposeBrowserContext", { browserContextId }, undefined, 5000).catch(() => {});
    if (session) {
      const closed = new Promise(resolve => session.server.close(resolve));
      session.server.closeAllConnections();
      await closed;
    }
    await unlink(temp).catch(() => {});
  }
}

export async function updateChromeDownload({ path, snapshot }, cleanedFile) {
  // Keep Chrome's path and file type. Its history entry opens whichever bytes are at that path.
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    if (!mediaType(path) || mediaType(path) !== mediaType(cleanedFile)) {
      throw new Error("Đuôi tệp trong Chrome không khớp với bản đã xử lý.");
    }
    await copyFile(cleanedFile, temp, constants.COPYFILE_EXCL);
    const current = await lstat(path, { bigint: true });
    if (!current.isFile() || ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => current[key] !== snapshot[key])) {
      throw new Error("Tệp tải xuống của Chrome đã thay đổi.");
    }
    await rename(temp, path);
    return { chrome_history_file: path };
  } catch (error) {
    return { chrome_history_error: error.message };
  } finally {
    await unlink(temp).catch(() => {});
  }
}
