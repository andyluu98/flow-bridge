#!/usr/bin/env node
// Command-line test driver: node src/cli.js status | gen "<prompt>" [--ref file]... [--char name] [--ar 1:1] [--n 2] [--size 2K]
//   | edit "<prompt>" --image file [--size 2K]
import { status, editImage, generateImage, generateVideo, removeBackground } from "./flow.js";
import { buildParams } from "./jobs.js";

const [cmd, ...rest] = process.argv.slice(2);
const opts = { reference_images: [] };
const words = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === "--ref") opts.reference_images.push(rest[++i]);
  else if (a === "--char") opts.character = rest[++i];
  else if (a === "--ar") opts.aspect_ratio = rest[++i];
  else if (a === "--n") opts.variants = Number(rest[++i]);
  else if (a === "--name") opts.name = rest[++i];
  else if (a === "--start") opts.start_frame = rest[++i];
  else if (a === "--end") opts.end_frame = rest[++i];
  else if (a === "--res") opts.resolution = rest[++i];
  else if (a === "--max") opts.max_credits = Number(rest[++i]);
  else if (a === "--target") opts.target = rest[++i];
  else if (a === "--image") opts.image = rest[++i];
  else if (a === "--size") opts.download_size = rest[++i].toUpperCase();
  else if (a === "--remove-watermark") opts.remove_watermark = true;
  else if (a === "--keep-watermark") opts.remove_watermark = false;
  else words.push(a);
}

try {
  if (cmd === "status") console.log(await status());
  else if (cmd === "gen") {
    const t0 = Date.now();
    const res = await generateImage(buildParams({ ...opts, prompt: words.join(" ") }), (m) => console.error(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`));
    console.log(JSON.stringify({ ...res, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2));
  } else if (cmd === "edit") {
    const t0 = Date.now();
    const res = await editImage(
      { image: opts.image, prompt: words.join(" "), name: opts.name, download_size: opts.download_size, remove_watermark: opts.remove_watermark },
      (m) => console.error(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`),
    );
    console.log(JSON.stringify({ ...res, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2));
  } else if (cmd === "video" || cmd === "nobg") {
    const t0 = Date.now();
    const log = (m) => console.error(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
    const res = cmd === "video"
      ? await generateVideo(buildParams({ ...opts, prompt: words.join(" ") }), log)
      : await removeBackground({ image: words.join(" "), target: opts.target, name: opts.name, remove_watermark: opts.remove_watermark }, log);
    console.log(JSON.stringify({ ...res, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2));
  } else console.log('Dùng: node src/cli.js status | gen "prompt" [--size 2K] | edit "prompt" --image path [--size 2K] | video "prompt" --max 15 | nobg path; logo tự xóa, thêm --keep-watermark để giữ nguyên');
} catch (e) {
  console.error("LỖI:", e.message);
  process.exitCode = 1;
}
setTimeout(() => process.exit(), 300);
