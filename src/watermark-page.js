// Runs in a temporary Chrome context with the installed FlowZero libraries.
async function cleanStill(source) {
  const bitmap = await createImageBitmap(source);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const result = await LocalGeminiWatermarkRemover.process(image);
  // FlowZero can trust a weak fixed anchor on some image sizes. Keep those originals.
  if (!result.applied || !result.touched || result.mode === "exact-anchor-trusted") return null;
  ctx.putImageData(image, 0, 0);
  return canvas.convertToBlob({ type: source.type, quality: 1 });
}

async function inspectClip(source, verifyLogo) {
  const { Input, BlobSource, ALL_FORMATS, VideoSampleSink } = Mediabunny;
  const input = new Input({ source: new BlobSource(source), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("Không tìm thấy luồng video.");
    const audio = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    const info = { audio: audio ? await audio.getCodec() : null, hasAudio: Boolean(audio), duration };
    if (!verifyLogo) return info;

    // The extension's video processor edits a fixed region on every frame.
    // Confirm the logo at that exact position on several frames before allowing the edit.
    const width = track.displayWidth ?? track.codedWidth;
    const height = track.displayHeight ?? track.codedHeight;
    const { x, y, w, h } = LocalGeminiWatermarkRemover.getVideoAnchor(width, height);
    if (x < 0 || y < 0) return { ...info, found: false };
    const mask = LocalGeminiWatermarkRemover.getVideoMask(w, h);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    let matches = 0;
    const timestamps = [0.2, 0.5, 0.8].map(fraction => duration * fraction);
    for await (const frame of new VideoSampleSink(track).samplesAtTimestamps(timestamps)) {
      if (!frame) continue;
      try {
        ctx.clearRect(0, 0, w, h);
        frame.draw(ctx, -x, -y, width, height);
        const patch = ctx.getImageData(0, 0, w, h);
        const hit = LocalGeminiWatermarkRemover.locate(patch, mask, 0, 0);
        if (hit?.ncc >= 0.45) matches++;
      } finally {
        frame.close();
      }
    }
    return { ...info, found: matches >= 2 };
  } finally {
    await input.dispose();
  }
}

async function cleanClip(source) {
  const before = await inspectClip(source, true);
  if (!before.found) return null;
  const result = await VideoWatermarkRemover.process(source);
  if (!result.applied) return null;
  const after = await inspectClip(result.blob, false);
  if (before.hasAudio !== after.hasAudio || before.audio !== after.audio ||
      Math.abs(before.duration - after.duration) > 0.15) {
    throw new Error("Video xuất ra khác luồng âm thanh hoặc thời lượng của bản gốc.");
  }
  return result.blob;
}

globalThis.processFlowWatermark = async function (type) {
  const response = await fetch("input");
  if (!response.ok) throw new Error("Không đọc được tệp Flow đã tải.");
  const source = await response.blob();
  const output = type === "video" ? await cleanClip(source) : await cleanStill(source);
  if (!output) return false;
  const saved = await fetch("output", { method: "POST", body: output });
  if (!saved.ok) throw new Error("Không ghi được bản đã xử lý.");
  return true;
};
