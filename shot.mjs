// debug helper: save a screenshot of the Flow tab
import { writeFileSync } from "node:fs";
import { getPage } from "./src/chrome.js";
const p = await getPage();
const { data } = await p.send("Page.captureScreenshot", { format: "jpeg", quality: 60 });
writeFileSync(process.argv[2] || "shot.jpg", Buffer.from(data, "base64"));
p.cdp.close(); setTimeout(() => process.exit(), 200);
