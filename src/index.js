#!/usr/bin/env node
// MCP server (stdio): lets Claude make images with Google Flow in the user's own signed-in Chrome window.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { z } from "zod";
import { status } from "./flow.js";
import { submit, wait, listJobs } from "./jobs.js";
import { saveCharacter, listCharacters } from "./characters.js";
import { OUTPUT_DIR, getPage, showWindow } from "./chrome.js";

const server = new McpServer({ name: "flow-bridge", version: "0.3.0" });

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: e.message || String(e) }] });
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const removeWatermark = z.boolean().optional().describe("Mặc định bật: tự xóa logo Flow trên tệp tải về, giữ bản gốc và trả bản _clean nếu nhận diện được logo. Đặt false để giữ nguyên tệp tải về.");
const downloadSize = z.enum(["1K", "2K", "4K", "8K"]).optional().describe('Kích thước tải về theo menu Download của Flow: "1K" là bản gốc (mặc định); 2K, 4K, 8K là bản gốc hoặc bản upscale tùy gói Flow');

// Sending each picture back costs roughly 1,500 tokens per 1024px image. Off by default: tools return file paths only.
// FLOW_BRIDGE_SHOW_IMAGES=1 turns it on for the whole server; show_images on a call overrides either way.
const SHOW_IMAGES_DEFAULT = process.env.FLOW_BRIDGE_SHOW_IMAGES === "1";
const wantImages = (v) => (v === undefined ? SHOW_IMAGES_DEFAULT : v);

function withImages(result, show) {
  const out = text(result);
  if (show && result.files) {
    for (const f of result.files) {
      const mime = MIME[extname(f).toLowerCase()];
      if (mime) out.content.push({ type: "image", data: readFileSync(f).toString("base64"), mimeType: mime });
    }
  }
  return out;
}

server.registerTool(
  "flow_status",
  {
    description: "Kiểm tra cửa sổ Chrome của flow-bridge: đã đăng nhập Google Flow chưa, đang ở dự án nào. Mở Chrome nếu chưa chạy.",
    inputSchema: {},
  },
  async () => {
    try {
      return text({ ...(await status()), output_dir: OUTPUT_DIR, jobs: listJobs().slice(-5) });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_generate_image",
  {
    description:
      "Tạo ảnh bằng Google Flow (Nano Banana) trong tài khoản của người dùng, rồi tự tải ảnh về máy. Ba cách dùng: " +
      "(1) chỉ prompt; (2) prompt + reference_images (ảnh sản phẩm/ảnh mẫu trên máy, tối đa 14); " +
      "(3) prompt + character (nhân vật đã lưu bằng flow_character_save, giữ mặt và trang phục đồng nhất). " +
      "Chờ tối đa wait_seconds; nếu chưa xong trả job_id để gọi flow_wait. Prompt nên viết tiếng Anh.",
    inputSchema: {
      prompt: z.string().describe("Mô tả ảnh cần tạo"),
      reference_images: z.array(z.string()).optional().describe("Đường dẫn tuyệt đối tới ảnh mẫu trên máy"),
      character: z.string().optional().describe("Tên nhân vật đã lưu trong thư viện"),
      aspect_ratio: z.string().optional().describe('Tỉ lệ khung, ví dụ "1:1", "4:5", "9:16", "16:9"'),
      variants: z.number().int().min(1).max(4).optional().describe("Số ảnh mỗi lượt, 1 đến 4 (mặc định 1)"),
      model: z.string().optional().describe('Model ảnh của Flow; mặc định "latest" (Nano Banana mới nhất)'),
      name: z.string().optional().describe("Tên ngắn đặt cho file ảnh"),
      download_size: downloadSize,
      remove_watermark: removeWatermark,
      wait_seconds: z.number().int().min(0).max(55).optional().describe("Chờ tối đa bao nhiêu giây (mặc định 45)"),
      show_images: z.boolean().optional().describe("Trả kèm ảnh để Claude xem (tốn token). Mặc định theo FLOW_BRIDGE_SHOW_IMAGES, không đặt thì tắt"),
    },
  },
  async (input) => {
    try {
      const job = submit(input);
      const res = await wait(job.id, input.wait_seconds ?? 45);
      return withImages(res, wantImages(input.show_images));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_edit_image",
  {
    description:
      "Sửa / render lại CHÍNH một tấm ảnh bằng trình Edit của Flow (ô \"What do you want to change?\"), rồi tải về. Khác flow_generate_image: " +
      "reference_images chỉ là nguyên liệu để Flow vẽ cảnh mới (đổi bố cục, hình khối), còn công cụ này giữ nguyên bố cục, góc máy, " +
      "hình khối của ảnh gốc. Dùng để render ảnh 3D / phối cảnh kiến trúc / sketch thành ảnh thật, đổi vật liệu, đổi phong cách. " +
      "Mỗi lượt ra 1 ảnh, cùng tỉ lệ với ảnh gốc. image là ảnh trên máy (ảnh do flow-bridge tạo sẽ dùng lại bản trong Flow). Prompt nên viết tiếng Anh.",
    inputSchema: {
      image: z.string().optional().describe("Đường dẫn tuyệt đối tới ảnh cần sửa"),
      media_id: z.string().optional().describe("Hoặc mã media của ảnh đã có trong dự án Flow"),
      prompt: z.string().describe("Yêu cầu thay đổi, ví dụ đổi vật liệu, ánh sáng, phong cách; nên dặn giữ nguyên hình khối"),
      name: z.string().optional().describe("Tên ngắn đặt cho file ảnh"),
      download_size: downloadSize,
      remove_watermark: removeWatermark,
      wait_seconds: z.number().int().min(0).max(55).optional().describe("Chờ tối đa bao nhiêu giây (mặc định 50)"),
      show_images: z.boolean().optional().describe("Trả kèm ảnh để Claude xem (tốn token). Mặc định theo FLOW_BRIDGE_SHOW_IMAGES, không đặt thì tắt"),
    },
  },
  async (input) => {
    try {
      const job = submit(input, "edit");
      return withImages(await wait(job.id, input.wait_seconds ?? 50), wantImages(input.show_images));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_generate_video",
  {
    description:
      "Tạo video clip bằng Google Flow (Veo / Omni) trong tài khoản người dùng rồi tự tải về máy. Tốn credit của Flow " +
      "(tài khoản miễn phí có 50 credit/ngày; 360p rẻ hơn 720p), nên luôn đặt max_credits. Cách dùng: chỉ prompt; " +
      "prompt + reference_images / character (ảnh tham chiếu); hoặc start_frame / end_frame (ảnh khung đầu, khung cuối, " +
      "khi đó Flow bỏ ảnh tham chiếu). Clip mất vài phút: thường trả job_id, gọi flow_wait nhiều lần tới khi xong.",
    inputSchema: {
      prompt: z.string().describe("Mô tả chuyển động, cảnh quay (nên viết tiếng Anh)"),
      reference_images: z.array(z.string()).optional(),
      character: z.string().optional(),
      start_frame: z.string().optional().describe("Ảnh khung đầu trên máy"),
      end_frame: z.string().optional().describe("Ảnh khung cuối trên máy"),
      aspect_ratio: z.enum(["16:9", "9:16"]).optional(),
      resolution: z.enum(["360p", "720p"]).optional().describe("Mặc định 360p"),
      variants: z.number().int().min(1).max(4).optional(),
      model: z.string().optional().describe('Model video của Flow, ví dụ "Omni 1.2 Flash", "Veo 3.1 - Lite"'),
      max_credits: z.number().int().min(0).describe("Không tạo nếu Flow báo giá cao hơn số này"),
      name: z.string().optional(),
      remove_watermark: removeWatermark,
      wait_seconds: z.number().int().min(0).max(55).optional(),
    },
  },
  async (input) => {
    try {
      const job = submit({ resolution: "360p", ...input }, "video");
      return text(await wait(job.id, input.wait_seconds ?? 45));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_remove_background",
  {
    description:
      "Tách nền một ảnh bằng chính công cụ Remove background của Flow (Select -> Extract -> Remove background), tải về PNG nền trong suốt. " +
      "image là ảnh trên máy (ảnh do flow-bridge tạo sẽ dùng lại bản trong Flow, ảnh khác sẽ được tải lên). " +
      "target là tên vật cần giữ bằng tiếng Anh (ví dụ \"mug\", \"bottle\", \"person\"); hoặc point [x, y] tỉ lệ 0 đến 1 trên ảnh.",
    inputSchema: {
      image: z.string().optional(),
      media_id: z.string().optional(),
      target: z.string().optional(),
      point: z.array(z.number()).length(2).optional(),
      name: z.string().optional(),
      remove_watermark: removeWatermark,
      wait_seconds: z.number().int().min(0).max(55).optional(),
      show_images: z.boolean().optional().describe("Trả kèm ảnh để Claude xem (tốn token). Mặc định theo FLOW_BRIDGE_SHOW_IMAGES, không đặt thì tắt"),
    },
  },
  async (input) => {
    try {
      const job = submit(input, "nobg");
      return withImages(await wait(job.id, input.wait_seconds ?? 50), wantImages(input.show_images));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_wait",
  {
    description: "Chờ một job Flow xong (tối đa wait_seconds) và trả đường dẫn tệp, kèm trạng thái xử lý logo (watermark).",
    inputSchema: {
      job_id: z.string(),
      wait_seconds: z.number().int().min(0).max(55).optional(),
      show_images: z.boolean().optional().describe("Trả kèm ảnh để Claude xem (tốn token). Mặc định theo FLOW_BRIDGE_SHOW_IMAGES, không đặt thì tắt"),
    },
  },
  async ({ job_id, wait_seconds, show_images }) => {
    try {
      return withImages(await wait(job_id, wait_seconds ?? 45), wantImages(show_images));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_character_save",
  {
    description: "Lưu hoặc bổ sung một nhân vật vào thư viện: tên, ảnh mẫu (đường dẫn trên máy) và mô tả ngắn bằng tiếng Anh. Dùng lại bằng tham số character của flow_generate_image.",
    inputSchema: {
      name: z.string(),
      images: z.array(z.string()).optional(),
      description: z.string().optional(),
    },
  },
  async (input) => {
    try {
      return text(saveCharacter(input));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "flow_characters",
  { description: "Liệt kê các nhân vật đã lưu trong thư viện của flow-bridge.", inputSchema: {} },
  async () => text(listCharacters()),
);

server.registerTool(
  "flow_open",
  {
    description:
      "Đưa cửa sổ Chrome của flow-bridge lên màn hình ở trang Google Flow, ví dụ để người dùng đăng nhập hoặc xem. " +
      "Bình thường cửa sổ chạy ngầm ngoài màn hình; lần tạo ảnh/video kế tiếp nó tự ẩn lại.",
    inputSchema: {},
  },
  async () => {
    try {
      const p = await getPage();
      await showWindow(p);
      return text({ url: await p.url() });
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
