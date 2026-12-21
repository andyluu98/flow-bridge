# flow-bridge

MCP server for Claude Code (and other MCP clients) that drives **Google Flow** (flow.google.com) in your own signed-in Chrome window: generate images and video clips, remove backgrounds with Flow's own tool, and download every result to your disk automatically.

MCP server cho Claude Code: tạo ảnh, tạo video, tách nền bằng Google Flow trong cửa sổ Chrome đã đăng nhập của chính bạn, tự tải kết quả về máy.

- Drives a dedicated Chrome profile over the Chrome DevTools Protocol by clicking Flow's buttons.
- Uses your own Google account and Flow quota. Image generation shows 0 credits; video uses Flow credits and every video call takes a `max_credits` cap.
- It does not bypass anything: if Flow's anti-abuse check refuses a request, the tool stops and reports it.

## Requirements

- Node.js 22+
- Google Chrome
- A Google account that can use Flow

## Install

```bash
git clone https://github.com/<you>/flow-bridge.git
cd flow-bridge
npm install
claude mcp add --scope user flow-bridge -- node /absolute/path/to/flow-bridge/src/index.js
```

First run: call `flow_open` (or `node src/cli.js status`). A Chrome window opens with a fresh profile in `~/.flow-bridge/chrome-profile`; sign in to Google there once. After that the window runs in the background: every image or video job parks it off-screen, and a newly started Chrome is parked as soon as it opens. It comes back on screen only when Flow needs signing in, or when you call `flow_open`. Set `FLOW_BRIDGE_SHOW=1` to keep it on screen.

## Tools

| Tool | What it does |
|---|---|
| `flow_status` | Signed in? Which Flow project? Recent jobs |
| `flow_open` | Open / bring up the Flow Chrome window (to sign in) |
| `flow_generate_image` | Image from a prompt; optional `reference_images` (product photos, up to 14) or `character`; `aspect_ratio`, `variants` 1-4, `download_size` 1K/2K/4K |
| `flow_edit_image` | Redraws one existing picture in Flow's editor (Edit → "What do you want to change?"), keeping its composition, camera and shapes; one result at the source's aspect ratio. Use it to render 3D models, sketches or architectural views into photos. `download_size` 1K/2K/4K |
| `flow_generate_video` | Clip from a prompt; optional references, `character`, or `start_frame` / `end_frame`; `resolution` 360p/720p; **`max_credits` required** |
| `flow_remove_background` | Flow's Select → Extract → Remove background; saves a transparent PNG. `target` names the object to keep ("mug", "bottle"), or `point` [x, y] in 0..1 |
| `flow_character_save` / `flow_characters` | Local character library (reference pictures + description) for consistent faces and outfits |
| `flow_wait` | Collect a job that took longer than one call (videos usually do) |

Results land in `output/YYYY-MM-DD/HHMMSS_name.png|mp4`, characters in `library/characters/<name>/`.

## CLI (for testing)

```bash
node src/cli.js status
node src/cli.js gen "A product photo of a ceramic mug on a wooden table" --ar 1:1 --n 2 --name mug
node src/cli.js gen "Place this exact product on a beach" --ref ./product.png
node src/cli.js gen "Linh holding the mug in a cafe" --char Linh --ar 4:5
node src/cli.js video "Slow push-in on a steaming mug" --ar 16:9 --res 360p --max 15
node src/cli.js nobg ./output/2026-01-01/120000_mug.png --target mug
node src/cli.js gen "A ceramic mug on a wooden table" --keep-watermark
node src/cli.js gen "A ceramic mug on a wooden table" --size 2K
node src/cli.js edit "Render this 3D model as a photo; keep every shape and the camera" --image ./house.png --size 2K
```

`FLOW_BRIDGE_DEBUG=1` prints step timings. `node shot.mjs out.jpg` saves a screenshot of the Flow tab.

Environment: `FLOW_BRIDGE_HOME`, `FLOW_BRIDGE_OUT`, `FLOW_BRIDGE_LIBRARY`, `FLOW_BRIDGE_PORT` (default 9333), `FLOW_BRIDGE_CHROME`, `FLOW_BRIDGE_SHOW`, `FLOW_BRIDGE_REMOVE_WATERMARK`, `FLOW_BRIDGE_SHOW_IMAGES`.

### Returning images to Claude (token cost)

By default the image tools return only JSON with the saved file paths (a few dozen tokens). To have the pictures themselves sent back so Claude can look at them (roughly 1,500 tokens per 1024px image), either:

- set `FLOW_BRIDGE_SHOW_IMAGES=1` for the server (for example `claude mcp add --scope user -e FLOW_BRIDGE_SHOW_IMAGES=1 flow-bridge -- node /path/to/src/index.js`), or
- pass `show_images: true` on a single call.

`show_images: false` on a call always wins over the server setting. Videos are never sent back, only their paths.

## Notes and limits

- **Reference images vs. editing**: in `flow_generate_image`, `reference_images` are ingredients: Flow draws a new scene from them and may change layout, floors, roofs or camera even when the prompt says not to. To keep a picture's shapes (a 3D model render, a sketch), use `flow_edit_image`.
- **Download size**: `1K` is the original. `2K` and `4K` are Flow's own upscales from the editor's Download menu, made on demand, so they take a little longer. `4K` is greyed out on lower Flow plans; the tool then stops with an error instead of downloading a smaller file.
- **Usage limit**: Flow limits how many images an account can make in a period, even at 0 credits. When the editor shows "You've reached your usage limit", `flow_edit_image` and `flow_remove_background` stop with that message.

- **Visible watermark**: removed automatically from every download of `flow_generate_image`, `flow_edit_image`, `flow_generate_video` and `flow_remove_background`. Pass `remove_watermark: false` (CLI: `--keep-watermark`) to keep a file as downloaded, or set `FLOW_BRIDGE_REMOVE_WATERMARK=0` to turn it off by default. If the logo cannot be found or cleaning fails, the original file is returned and `watermark` gives the reason; the download itself never fails because of it.
- Watermark processing uses the locally installed FlowZero extension's libraries inside a temporary Chrome context. On Windows, `flow-bridge` searches Chrome's standard profile folders for the extension. Set `FLOW_BRIDGE_WATERMARK_EXTENSION` to the extension's version directory (the folder containing `lib`) to use a specific installation. No extension installation is needed in the `flow-bridge` Chrome profile.
- The original stays under `output`. If processing succeeds, `files` points to the new `_clean` file in the same format and `watermark` lists the status and original path. Processing targets the visible sparkle and supports source files up to 256 MiB.
- When a native download is cleaned, its Chrome history entry opens the processed version under the same download name. If the logo cannot be confirmed or cleaning fails, the entry still opens the original. If updating Chrome's copy fails, the `_clean` file remains available under `output` and the result includes `chrome_history_error`.
- **Background removal** keeps the one segment Flow selects. Products work well; on people Flow segments body parts (hair, jacket), so the result is the part, not the whole person.
- Selectors follow Flow's English UI (the tab is opened with `?hl=en`) and live in `src/flow.js`. If Flow changes its UI and a step reports "could not find ...", update the matching name there.
- Chrome 136+ does not allow DevTools control of your everyday profile, which is why a separate profile is used.
- **Background window**: the window is moved far off-screen rather than minimised (a minimised window stops drawing, so clicks stall) or run headless (Google may treat a headless browser as automated). Chrome's icon stays in the taskbar; use `flow_open` to see the window, since clicking the icon restores it off-screen.

## License

MIT
