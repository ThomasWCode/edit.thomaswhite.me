// The browser's part of an upload (claude-uploads.js has the rules): reading
// the file, the copy of an image Claude sees (redrawn on a canvas, so no
// metadata such as a GPS position goes with it), and a video's still frames
// (a <video> seeked to each time, drawn on a canvas). Covered by
// tests/e2e/ask-claude.spec.mjs.

import { classifyUpload, FRAME_LONG_EDGE, fitWithin, frameTimes, hasLocation, IMAGE_LONG_EDGE, MAX_TEXT_BYTES } from "./claude-uploads.js";

// Enough of a file for its signature and its EXIF block.
const HEAD_BYTES = 256 * 1024;
const VIDEO_TIMEOUT_MS = 15_000;

async function bytesOf(file, length = file.size) {
  return new Uint8Array(await file.slice(0, length).arrayBuffer());
}

function canvasBlob(source, width, height, type, quality) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(source, 0, 0, width, height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The browser couldn't draw it."))), type, quality));
}

// What a file is, before anything is sent: { kind, mediaType } or
// { kind: "refused", reason }. Reads the whole file only when it's text.
export async function checkUpload(file) {
  const text = file.size <= MAX_TEXT_BYTES;
  return classifyUpload({ name: file.name, size: file.size, bytes: await bytesOf(file, text ? file.size : HEAD_BYTES) });
}

// An upload ready to send: { meta, sends, text } where meta is what the
// conversation keeps (claude-uploads.js's uploadLine reads it), sends the
// files for the Files API ([{ blob, name }]: an image's copy, a video's frames,
// a PDF as it is) and text a text file's words.
export async function prepareUpload(file, kind) {
  const meta = { name: file.name, kind: kind.kind, mediaType: kind.mediaType, size: file.size };
  if (kind.kind === "text") {
    return { meta, sends: [], text: new TextDecoder("utf-8", { fatal: true }).decode(await bytesOf(file)) };
  }
  if (kind.kind === "pdf") return { meta, sends: [{ blob: file, name: file.name }], text: null };
  if (kind.kind === "image") {
    meta.location = hasLocation(await bytesOf(file, HEAD_BYTES));
    // createImageBitmap turns the picture as its EXIF orientation says.
    const bitmap = await createImageBitmap(file).catch(() => {
      throw new Error(`The browser couldn't read ${file.name} as an image.`);
    });
    meta.width = bitmap.width;
    meta.height = bitmap.height;
    meta.sent = fitWithin(bitmap.width, bitmap.height, IMAGE_LONG_EDGE);
    // A JPEG stays JPEG; anything else becomes PNG, keeping transparency.
    const type = kind.mediaType === "image/jpeg" ? "image/jpeg" : "image/png";
    const blob = await canvasBlob(bitmap, meta.sent.width, meta.sent.height, type, 0.9);
    bitmap.close();
    return { meta, sends: [{ blob, name: `${file.name}.${type === "image/jpeg" ? "jpg" : "png"}` }], text: null };
  }
  return { meta, ...(await videoFrames(file, meta)), text: null };
}

// A video's frames, every two seconds or spread over it (claude-uploads.js).
async function videoFrames(file, meta) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  const once = (event) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The browser took too long to read ${file.name}.`)), VIDEO_TIMEOUT_MS);
      video.addEventListener(event, () => (clearTimeout(timer), resolve()), { once: true });
      video.addEventListener("error", () => (clearTimeout(timer), reject(new Error(`The browser can't play ${file.name}: convert it to MP4 (H.264) and upload that.`))), { once: true });
    });
  try {
    const loaded = once("loadeddata");
    video.src = url;
    await loaded;
    meta.width = video.videoWidth;
    meta.height = video.videoHeight;
    meta.duration = video.duration;
    const size = fitWithin(video.videoWidth, video.videoHeight, FRAME_LONG_EDGE);
    const sends = [];
    for (const [index, time] of frameTimes(video.duration).entries()) {
      const seeked = once("seeked");
      video.currentTime = time;
      await seeked;
      sends.push({ blob: await canvasBlob(video, size.width, size.height, "image/jpeg", 0.8), name: `${file.name}-frame-${index + 1}.jpg` });
    }
    meta.frames = sends.length;
    return { sends };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
