// What Ask Claude does with an upload, kept pure so the unit tests cover it:
// what kind of file it is (from its bytes, not its name), the size of the
// copy Claude sees, the video frames taken, whether it carries location data,
// and where place_upload may put it. claude-panel.js does the browser part
// (canvas, <video>, the Files API); app.js keeps the placed files.

// The long edge of the copy of an image Claude sees: the high-resolution
// tier's limit, and under the 3,000 pixels allowed when a request holds over
// 20 images. Video frames are smaller: twenty of them go at once.
export const IMAGE_LONG_EDGE = 2576;
export const FRAME_LONG_EDGE = 768;
export const FRAME_EVERY_SECONDS = 2;
export const MAX_FRAMES = 20;
// Images in one request: the most the API takes on a 200,000-token model.
// The history goes with every request, so a conversation holds no more.
export const MAX_REQUEST_IMAGES = 100;
// Images in one conversation (frames included) after Tom's uploads: under
// MAX_REQUEST_IMAGES, with room for view_image.
export const MAX_CONVERSATION_IMAGES = 80;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_TEXT_BYTES = 200 * 1024;
// A PDF goes to Claude as it is, through the Worker, which takes 32 MB at most
// for the whole request: a megabyte is left for the multipart envelope.
export const MAX_PDF_BYTES = 31 * 1024 * 1024;
// The largest file placed on the site: GitHub warns above 50 MB and refuses above 100 MB.
export const MAX_SITE_BYTES = 50 * 1024 * 1024;

const IMAGE_TYPES = { "image/png": [".png"], "image/jpeg": [".jpg", ".jpeg"], "image/gif": [".gif"], "image/webp": [".webp"] };
const VIDEO_TYPES = { "video/mp4": [".mp4", ".m4v"], "video/quicktime": [".mov"], "video/webm": [".webm"] };
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".csv", ".html", ".htm", ".json"]);
const OFFICE = new Set([".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".pages", ".numbers", ".key"]);

export function extensionOf(name) {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

const startsWith = (bytes, signature, offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);
const ascii = (text) => Array.from(text, (character) => character.charCodeAt(0));

// The media type the bytes say, or null.
export function sniffType(bytes) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(bytes, ascii("%PDF-"))) return "application/pdf";
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (startsWith(bytes, ascii("ftyp"), 4)) {
    // HEIF photos share the MP4 container: told apart by the brand.
    if (["heic", "heix", "mif1", "msf1"].some((brand) => startsWith(bytes, ascii(brand), 8))) return "image/heic";
    return startsWith(bytes, ascii("qt  "), 8) ? "video/quicktime" : "video/mp4";
  }
  return null;
}

function isUtf8(bytes) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// { kind: "image" | "video" | "pdf" | "text", mediaType } for a file Claude
// can take, or { kind: "refused", reason }. `bytes` may be the first few KB:
// enough to sniff, and the whole file only for text.
export function classifyUpload({ name, size, bytes }) {
  const extension = extensionOf(name);
  if (size > MAX_UPLOAD_BYTES) return { kind: "refused", reason: `${name} is over 100 MB.` };
  if (extension === ".svg") return { kind: "refused", reason: `${name} is an SVG: it can carry scripts, so it isn't taken. Export it as PNG.` };
  if (OFFICE.has(extension)) return { kind: "refused", reason: `${name} is an Office file: export it as PDF and upload that.` };
  const sniffed = sniffType(bytes);
  // Only Safari decodes HEIC, so Claude's copy can't be made elsewhere.
  if (sniffed === "image/heic" || extension === ".heic" || extension === ".heif") {
    return { kind: "refused", reason: `${name} is a HEIC photo, which most browsers can't read: export it as JPEG and upload that.` };
  }
  if (sniffed && IMAGE_TYPES[sniffed]) return { kind: "image", mediaType: sniffed };
  if (sniffed && VIDEO_TYPES[sniffed]) return { kind: "video", mediaType: sniffed };
  if (sniffed === "application/pdf") {
    if (size > MAX_PDF_BYTES) return { kind: "refused", reason: `${name} is over 31 MB, the most a PDF can be sent to Claude: send the pages that matter.` };
    return { kind: "pdf", mediaType: sniffed };
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    if (size > MAX_TEXT_BYTES) return { kind: "refused", reason: `${name} is over 200 KB of text: send the part that matters.` };
    if (!isUtf8(bytes)) return { kind: "refused", reason: `${name} isn't UTF-8 text.` };
    return { kind: "text", mediaType: "text/plain" };
  }
  return { kind: "refused", reason: `${name} isn't an image, a video, a PDF or a text file Claude can read.` };
}

// The size that fits within `edge` on the long side, never enlarged.
export function fitWithin(width, height, edge) {
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// The images in some messages or content blocks: Tom's uploads, a video's
// frames, and what view_image showed (inside its tool result).
export function imagesIn(items) {
  let count = 0;
  for (const item of items ?? []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "image") count += 1;
    else if (Array.isArray(item.content)) count += imagesIn(item.content);
  }
  return count;
}

// When to take a video's frames: every two seconds from the start, at most
// twenty, spread over the whole video when it is longer than forty seconds.
export function frameTimes(duration) {
  if (!(duration > 0)) return [0];
  const count = Math.min(MAX_FRAMES, Math.floor(duration / FRAME_EVERY_SECONDS) + 1);
  const step = count === MAX_FRAMES ? duration / MAX_FRAMES : FRAME_EVERY_SECONDS;
  return Array.from({ length: count }, (_, index) => Math.min(Number((index * step).toFixed(3)), Math.max(0, duration - 0.05)));
}

// Whether EXIF data in the file holds a GPS position: the site keeps
// originals as they are, so such a photo would publish where it was taken.
// Reads JPEG APP1, PNG eXIf and WebP EXIF, wherever in the file they are;
// anything unreadable is "no".
export function hasLocation(bytes) {
  const tiff = exifStart(bytes);
  return tiff === null ? false : tiffHasGps(bytes, tiff);
}

function exifStart(bytes) {
  const type = sniffType(bytes);
  if (type === "image/jpeg") {
    let offset = 2;
    while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
      const marker = bytes[offset + 1];
      if (marker === 0xda || marker === 0xd9) return null;
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (marker === 0xe1 && startsWith(bytes, ascii("Exif\0\0"), offset + 4)) return offset + 10;
      offset += 2 + length;
    }
    return null;
  }
  if (type === "image/png") {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length = ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
      // eXIf may follow the image data, so the walk goes on past IDAT.
      if (startsWith(bytes, ascii("eXIf"), offset + 4)) return offset + 8;
      if (startsWith(bytes, ascii("IEND"), offset + 4)) return null;
      offset += 12 + length;
    }
    return null;
  }
  if (type === "image/webp") {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const length = bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | ((bytes[offset + 7] << 24) >>> 0);
      if (startsWith(bytes, ascii("EXIF"), offset)) {
        const start = offset + 8;
        return startsWith(bytes, ascii("Exif\0\0"), start) ? start + 6 : start;
      }
      offset += 8 + length + (length % 2);
    }
    return null;
  }
  return null;
}

// Whether an MP4 or QuickTime video's moov box (the whole box, header
// included) holds a position: a ©xyz box in a udta (Android's camera, and
// QuickTime), or Apple's location key in a metadata box. A phone video's
// original, placed, would publish where it was filmed. Unreadable is "no".
export function videoHasLocation(moov) {
  const key = ascii("com.apple.quicktime.location.ISO6709");
  for (let offset = 0; offset + key.length <= moov.length; offset += 1) if (startsWith(moov, key, offset)) return true;
  return boxesHoldXyz(moov, 0, moov.length);
}

const BOX_CONTAINERS = new Set(["moov", "trak", "udta"]);

function boxesHoldXyz(bytes, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    const size = ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3] || end - offset;
    if (size < 8 || offset + size > end) return false;
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (type === "©xyz") return true;
    if (BOX_CONTAINERS.has(type) && boxesHoldXyz(bytes, offset + 8, offset + size)) return true;
    offset += size;
  }
  return false;
}

// IFD0's GPSInfo tag (0x8825) pointing at a GPS IFD with at least one entry.
function tiffHasGps(bytes, start) {
  if (start + 8 > bytes.length) return false;
  const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
  if (!little && !(bytes[start] === 0x4d && bytes[start + 1] === 0x4d)) return false;
  const u16 = (at) => (little ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1]);
  const u32 = (at) => (little ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) + bytes[at + 3] * 2 ** 24 : bytes[at] * 2 ** 24 + ((bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]));
  const ifd = start + u32(start + 4);
  if (ifd + 2 > bytes.length) return false;
  const entries = u16(ifd);
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > bytes.length) return false;
    if (u16(entry) !== 0x8825) continue;
    const gps = start + u32(entry + 8);
    return gps + 2 <= bytes.length && u16(gps) > 0;
  }
  return false;
}

// Why place_upload can't put an upload of this kind at `path`, or null.
// Images and videos go under Images/ (not Images/optimized/, which "Prepare
// media" fills), a PDF at the top level beside the CV (docs/ isn't built into
// the site, so a PDF there would never be served); the extension must match
// the bytes.
export function placeRefusal(path, { kind, mediaType, size = 0 }) {
  const extension = extensionOf(path);
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return "The file name may use only letters, digits, '.', '_' and '-', and must start with a letter or digit.";
  if (size > MAX_SITE_BYTES) return "This upload is over 50 MB, too large for the site's repository (GitHub warns above 50 MB): Tom can compress or shorten it and upload it again.";
  if (kind === "image" || kind === "video") {
    if (!path.startsWith("Images/") || path.startsWith("Images/optimized/")) return "Images and videos go under Images/ (Images/optimized/ is for the derivatives Prepare media makes).";
    const allowed = (kind === "image" ? IMAGE_TYPES : VIDEO_TYPES)[mediaType] ?? [];
    if (!allowed.includes(extension)) return `This upload is ${mediaType}, so its name must end in ${allowed.join(" or ")}.`;
    // The site's rule (its AGENTS.md, "Images"), which Prepare media needs too.
    if (!/^Images\/[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+$/.test(path)) {
      return "Images and videos go directly in Images/, named in lowercase words joined by hyphens, such as Images/talk-2026.jpg (the site's rule, which Prepare media needs).";
    }
    return null;
  }
  if (kind === "pdf") {
    if (path.includes("/")) return "A PDF goes at the top level, beside Tom-White-CV.pdf (docs/ isn't part of the built site).";
    if (extension !== ".pdf") return "A PDF's name must end in .pdf.";
    return null;
  }
  return "Only images, videos and PDFs are placed: for text, write the file with create.";
}

// The line each upload adds to Tom's message, so Claude can name it.
export function uploadLine(upload) {
  const size = upload.size >= 1024 * 1024 ? `${(upload.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(upload.size / 1024))} KB`;
  const parts = [upload.mediaType, size];
  if (upload.width && upload.height) parts.push(`${upload.width}×${upload.height}`);
  if (upload.duration) parts.push(`${upload.duration.toFixed(1)} s`);
  let line = `Upload ${upload.id}: ${upload.name} (${parts.join(", ")})`;
  if (upload.kind === "image" && upload.sent && (upload.sent.width !== upload.width || upload.sent.height !== upload.height)) {
    line += `; you see a copy ${upload.sent.width}×${upload.sent.height}, and place_upload places the original`;
  }
  if (upload.kind === "video") line += `; you see ${upload.frames} still frames (one every ${FRAME_EVERY_SECONDS} s or spread over it), not the video`;
  if (upload.location) line += "; it holds GPS location data";
  return `${line}.`;
}
