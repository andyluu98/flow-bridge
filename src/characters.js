// Local character library: a character is a folder of reference pictures plus a short description,
// attached to every prompt that names it so the person stays the same across images.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { LIBRARY_DIR } from "./chrome.js";

const DIR = join(LIBRARY_DIR, "characters");
const IMG = /\.(png|jpe?g|webp)$/i;

const key = (name) =>
  name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .replace(/[^\w-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();

export function saveCharacter({ name, images = [], description }) {
  if (!name?.trim()) throw new Error("Thiếu tên nhân vật.");
  const dir = join(DIR, key(name));
  mkdirSync(dir, { recursive: true });
  const metaFile = join(dir, "character.json");
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, "utf8")) : { name };
  const existing = readdirSync(dir).filter((f) => IMG.test(f)).length;
  images.forEach((src, i) => {
    if (!existsSync(src)) throw new Error(`Không thấy ảnh: ${src}`);
    copyFileSync(src, join(dir, `ref-${String(existing + i + 1).padStart(2, "0")}${extname(src).toLowerCase()}`));
  });
  if (description !== undefined) meta.description = description;
  meta.name = name;
  writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  return getCharacter(name);
}

export function getCharacter(name) {
  const dir = join(DIR, key(name));
  if (!existsSync(dir)) throw new Error(`Chưa có nhân vật "${name}". Có: ${listCharacters().map((c) => c.name).join(", ") || "(trống)"}`);
  const metaFile = join(dir, "character.json");
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, "utf8")) : { name };
  const images = readdirSync(dir)
    .filter((f) => IMG.test(f))
    .sort()
    .map((f) => join(dir, f));
  return { name: meta.name || basename(dir), description: meta.description || "", images, dir };
}

export function listCharacters() {
  if (!existsSync(DIR)) return [];
  return readdirSync(DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      try {
        const c = getCharacter(d.name);
        return { name: c.name, description: c.description, images: c.images.length };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
