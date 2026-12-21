// One-at-a-time job queue: Flow has one composer, so generations run in order.
import { editImage, generateImage, generateVideo, removeBackground } from "./flow.js";
import { getCharacter } from "./characters.js";

const jobs = new Map();
let chain = Promise.resolve();
let seq = 0;

export function buildParams(input) {
  const references = [...(input.reference_images || [])];
  let prompt = input.prompt;
  if (input.character) {
    const c = getCharacter(input.character);
    if (!c.images.length) throw new Error(`Nhân vật "${c.name}" chưa có ảnh mẫu.`);
    references.unshift(...c.images);
    if (c.description) prompt = `${prompt}. The character is ${c.name}: ${c.description}. Keep the character's face, hair and outfit exactly as in the reference images.`;
    else prompt = `${prompt}. Keep the character exactly as in the reference images.`;
  }
  if (references.length > 14) throw new Error("Flow nhận tối đa 14 ảnh tham chiếu mỗi lượt.");
  return { ...input, prompt, references, variants: input.variants || 1 };
}

const RUNNERS = { image: generateImage, video: generateVideo, nobg: removeBackground, edit: editImage };

export function submit(input, kind = "image") {
  const params = kind === "nobg" || kind === "edit" ? { ...input } : buildParams(input);
  const id = `job${++seq}-${Date.now().toString(36)}`;
  const job = { id, status: "queued", progress: "Đang xếp hàng", params, created: Date.now() };
  jobs.set(id, job);
  chain = chain.then(async () => {
    job.status = "running";
    try {
      const res = await RUNNERS[kind]({ ...params, jobId: id }, (msg) => (job.progress = msg));
      Object.assign(job, { status: "done", progress: "Xong", ...res });
    } catch (e) {
      Object.assign(job, { status: "failed", error: e.message, progress: "Lỗi" });
    }
    job.finished = Date.now();
  });
  return job;
}

export async function wait(id, seconds = 45) {
  const job = jobs.get(id);
  if (!job) throw new Error(`Không có job ${id}.`);
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && (job.status === "queued" || job.status === "running")) await new Promise((r) => setTimeout(r, 1000));
  return view(job);
}

export function view(job) {
  const out = { job_id: job.id, status: job.status, progress: job.progress };
  if (job.files) out.files = job.files;
  if (job.watermark) out.watermark = job.watermark;
  if (job.credits !== undefined) out.credits = job.credits;
  if (job.selected) out.selected = job.selected;
  if (job.error) out.error = job.error;
  if (job.finished) out.seconds = Math.round((job.finished - job.created) / 1000);
  if (job.status === "queued" || job.status === "running") out.next = "Gọi flow_wait với job_id này để lấy kết quả.";
  return out;
}

export const listJobs = () => [...jobs.values()].map(view);
