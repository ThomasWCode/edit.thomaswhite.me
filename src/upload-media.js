// The browser's part of an upload (claude-uploads.js has the rules): reading
// the file, the copy of an image Claude sees (redrawn on a canvas, so no
// metadata such as a GPS position goes with it), and a video's still frames
// (a <video> seeked to each time, drawn on a canvas). Covered by
// tests/e2e/ask-claude.spec.mjs.

import { classifyUpload, FRAME_LONG_EDGE, fitWithin, frameTimes, hasLocation, IMAGE_LONG_EDGE, MAX_TEXT_BYTES, videoHasLocation } from "./claude-uploads.js";

// Enough of a file for its signature.
const HEAD_BYTES = 256 * 1024;
// A phone video's moov box is a few hundred kilobytes a minute; a larger one
// isn't read for a location.
const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const VIDEO_TIMEOUT_MS = 15_000;

async function bytesOf(file, length = file.size, start = 0) {
  return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
}

// An MP4 or QuickTime video's moov box, found by its top-level boxes' headers
// alone (a phone often writes it after the media data); null if it can't be.
async function moovOf(file) {
  let offset = 0;
  while (offset + 8 <= file.size) {
    const head = await bytesOf(file, 16, offset);
    const view = new DataView(head.buffer);
    let size = view.getUint32(0);
    if (size === 1 && head.length >= 16) size = view.getUint32(8) * 2 ** 32 + view.getUint32(12);
    else if (size === 0) size = file.size - offset;
    if (size < 8) return null;
    if (String.fromCharCode(...head.subarray(4, 8)) === "moov") return size > MAX_MOOV_BYTES ? null : bytesOf(file, size, offset);
    offset += size;
  }
  return null;
}

// Whether a photo or an MP4 or QuickTime video holds a GPS position
// (claude-uploads.js reads it). A photo is read whole: a WebP's EXIF, or a
// PNG's eXIf, can follow its image data. Null when the file wasn't read for
// one: another kind of video, or a moov box not found or too large to read.
export async function locationOf(file, kind) {
  if (kind.kind === "image") return hasLocation(await bytesOf(file));
  if (kind.mediaType !== "video/mp4" && kind.mediaType !== "video/quicktime") return null;
  const moov = await moovOf(file).catch(() => null);
  return moov ? videoHasLocation(moov) : null;
}

function canvasBlob(source, width, height, type, quality) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(source, 0, 0, width, height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The browser couldn't draw it."))), type, quality));
}

// The copy of an image view_image shows Claude: { blob, mediaType, width,
// height, scaled }. As it is when its long edge is within IMAGE_LONG_EDGE (or
// the browser can't read it: the API then says why); otherwise redrawn to fit,
// as an upload's copy is, since the history keeps it for every later turn.
export async function viewableImage(blob, mediaType) {
  const bitmap = await createImageBitmap(blob).catch(() => null);
  if (!bitmap) return { blob, mediaType, scaled: false };
  try {
    const { width, height } = bitmap;
    if (Math.max(width, height) <= IMAGE_LONG_EDGE) return { blob, mediaType, width, height, scaled: false };
    const size = fitWithin(width, height, IMAGE_LONG_EDGE);
    const type = mediaType === "image/jpeg" ? "image/jpeg" : "image/png";
    return { blob: await canvasBlob(bitmap, size.width, size.height, type, 0.9), mediaType: type, ...size, scaled: true };
  } finally {
    bitmap.close();
  }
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
    meta.location = await locationOf(file, kind);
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
  meta.location = await locationOf(file, kind);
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
