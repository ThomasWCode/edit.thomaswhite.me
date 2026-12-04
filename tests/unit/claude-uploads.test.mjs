import assert from "node:assert/strict";
import { File } from "node:buffer";
import { test } from "node:test";
import { classifyUpload, fitWithin, frameTimes, hasLocation, imagesIn, placeRefusal, sniffType, uploadLine, videoHasLocation } from "../../src/claude-uploads.js";
import { locationOf } from "../../src/upload-media.js";

const bytes = (...parts) => Uint8Array.from(parts.flatMap((part) => (typeof part === "string" ? Array.from(part, (c) => c.charCodeAt(0)) : part)));
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 13], "IHDR");
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xda]);
const upload = (name, data, size = data.length) => classifyUpload({ name, size, bytes: data });

// A little-endian TIFF block: IFD0 with one entry, GPSInfo (0x8825), pointing
// at a GPS IFD with `gpsEntries` entries.
function tiff(gpsEntries) {
  const u16 = (value) => [value & 0xff, value >> 8];
  const u32 = (value) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24];
  const gps = [...u16(gpsEntries), ...Array.from({ length: gpsEntries }, () => [...u16(0), ...u16(1), ...u32(4), 2, 2, 0, 0]).flat()];
  return ["I".charCodeAt(0), "I".charCodeAt(0), ...u16(42), ...u32(8), ...u16(1), ...u16(0x8825), ...u16(4), ...u32(1), ...u32(26), ...u32(0), ...gps];
}
const jpegWithExif = (block) => bytes([0xff, 0xd8, 0xff, 0xe1, 0, block.length + 8], "Exif\0\0", block, [0xff, 0xda]);

test("an upload's kind comes from its bytes, not its name", () => {
  assert.equal(sniffType(PNG), "image/png");
  assert.equal(sniffType(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 ")), "image/webp");
  assert.equal(sniffType(bytes([0, 0, 0, 24], "ftypqt  ")), "video/quicktime");
  assert.equal(sniffType(bytes([0, 0, 0, 24], "ftypisom")), "video/mp4");
  assert.deepEqual(upload("photo.txt", JPEG), { kind: "image", mediaType: "image/jpeg" });
  assert.deepEqual(upload("talk.pdf", bytes("%PDF-1.7")), { kind: "pdf", mediaType: "application/pdf" });
  assert.deepEqual(upload("notes.md", bytes("# Notes\n")), { kind: "text", mediaType: "text/plain" });
  assert.equal(upload("notes.md", bytes([0xff, 0xfe, 0x00])).kind, "refused", "not UTF-8");
  assert.match(upload("logo.svg", bytes("<svg/>")).reason, /SVG/);
  assert.match(upload("essay.docx", bytes("PK")).reason, /export it as PDF/);
  assert.match(upload("IMG_0001.HEIC", bytes([0, 0, 0, 24], "ftypheic")).reason, /export it as JPEG/);
  assert.match(upload("renamed.jpg", bytes([0, 0, 0, 24], "ftypmif1")).reason, /HEIC/, "known by its bytes too");
  assert.match(upload("big.png", PNG, 101 * 1024 * 1024).reason, /over 100 MB/);
  // A PDF is sent whole through the Worker, which takes 32 MB at most.
  assert.equal(upload("slides.pdf", bytes("%PDF-1.7"), 31 * 1024 * 1024).kind, "pdf");
  assert.match(upload("slides.pdf", bytes("%PDF-1.7"), 31 * 1024 * 1024 + 1).reason, /over 31 MB/);
  assert.match(upload("long.txt", bytes("x"), 201 * 1024).reason, /over 200 KB/);
  assert.equal(upload("app.exe", bytes("MZ")).kind, "refused");
});

test("the images in a history are counted wherever they are: Tom's uploads, a video's frames, view_image's results", () => {
  const image = (id) => ({ type: "image", source: { type: "file", file_id: id } });
  const messages = [
    { role: "user", content: [{ type: "text", text: "Upload u1" }, image("f1"), image("f2"), image("f3"), { type: "document", source: { type: "file", file_id: "f4" } }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "view_image", input: { path: "Images/a.png" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "Images/a.png (2 KB)" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } }] }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "There is no file x.png.", is_error: true }] },
    { role: "user", content: "Plain text." },
  ];
  assert.equal(imagesIn(messages), 4);
  assert.equal(imagesIn([]), 0);
  assert.equal(imagesIn(undefined), 0);
});

test("sizes fit the long edge without enlarging, and frames cover the video", () => {
  assert.deepEqual(fitWithin(4032, 3024, 2576), { width: 2576, height: 1932 });
  assert.deepEqual(fitWithin(800, 600, 2576), { width: 800, height: 600 });
  assert.deepEqual(frameTimes(5), [0, 2, 4]);
  const long = frameTimes(100);
  assert.equal(long.length, 20);
  assert.equal(long[1], 5);
  assert.ok(long.at(-1) < 100);
  assert.deepEqual(frameTimes(Number.NaN), [0]);
});

test("GPS data is found in a JPEG's EXIF, and an EXIF without it is not flagged", () => {
  assert.equal(hasLocation(jpegWithExif(tiff(1))), true);
  assert.equal(hasLocation(jpegWithExif(tiff(0))), false, "an empty GPS IFD holds no position");
  assert.equal(hasLocation(JPEG), false);
  assert.equal(hasLocation(PNG), false);
  assert.equal(hasLocation(jpegWithExif([1, 2, 3])), false, "unreadable EXIF is not a position");
  // The same TIFF block in a PNG eXIf chunk.
  const block = tiff(2);
  const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, block.length], "eXIf", block, [0, 0, 0, 0]);
  assert.equal(hasLocation(png), true);
});

// Strings, arrays and byte arrays as one byte array.
const join = (...parts) => {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : typeof part === "string" ? Uint8Array.from(part, (c) => c.charCodeAt(0)) : Uint8Array.from(part)));
  const out = new Uint8Array(arrays.reduce((total, array) => total + array.length, 0));
  let offset = 0;
  for (const array of arrays) {
    out.set(array, offset);
    offset += array.length;
  }
  return out;
};
// A big-endian box (MP4/QuickTime) or a little-endian RIFF chunk (WebP).
const box = (type, ...content) => {
  const body = join(...content);
  const size = body.length + 8;
  return join([size >>> 24, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff], type, body);
};
const chunk = (type, body) => join(type, [body.length & 0xff, (body.length >> 8) & 0xff, (body.length >> 16) & 0xff, body.length >>> 24], body, body.length % 2 ? [0] : []);

test("a location is found wherever the file holds it: a photo's EXIF past its image data, a video's moov after its media", async () => {
  const image = { kind: "image", mediaType: "image/webp" };
  const exif = chunk("EXIF", join("Exif\0\0", tiff(1)));
  // Image data larger than the 256 KB once read, then the EXIF, as the WebP
  // container places it.
  const pixels = chunk("VP8L", new Uint8Array(300 * 1024));
  const webp = (...chunks) => new File([join("RIFF", [0, 0, 0, 0], "WEBP"), ...chunks], "photo.webp");
  assert.equal(await locationOf(webp(pixels, exif), image), true);
  assert.equal(await locationOf(webp(pixels), image), false);
  // A PNG's eXIf after its IDAT.
  const block = tiff(1);
  const png = join(PNG.slice(0, 8), [0, 0, 0, 4], "IDAT", [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, block.length], "eXIf", block, [0, 0, 0, 0], [0, 0, 0, 0], "IEND");
  assert.equal(await locationOf(new File([png], "photo.png"), { kind: "image", mediaType: "image/png" }), true);

  // A phone's video: the moov box after a large mdat, its position in udta.
  const quicktime = { kind: "video", mediaType: "video/quicktime" };
  const ftyp = box("ftyp", "qt  ", [0, 0, 0, 0]);
  const mdat = box("mdat", new Uint8Array(400 * 1024));
  const filmed = box("moov", box("mvhd", new Uint8Array(100)), box("udta", box("©xyz", [0, 17, 0x15, 0xc7], "+12.3456-012.3456/")));
  const unplaced = box("moov", box("mvhd", new Uint8Array(100)), box("udta", box("©swr", "Lavf")));
  assert.equal(await locationOf(new File([ftyp, mdat, filmed], "clip.mov"), quicktime), true);
  assert.equal(await locationOf(new File([ftyp, mdat, unplaced], "clip.mov"), quicktime), false);
  // Apple's metadata key, in a moov's meta box.
  const keyed = box("moov", box("meta", box("keys", [0, 0, 0, 0, 0, 0, 0, 1], box("mdta", "com.apple.quicktime.location.ISO6709"))));
  assert.equal(await locationOf(new File([ftyp, mdat, keyed], "clip.mp4"), { kind: "video", mediaType: "video/mp4" }), true);
  // A WebM, or a video with no moov, isn't read for one: null, never false, so
  // it isn't called clean.
  assert.equal(await locationOf(new File([ftyp, mdat], "clip.mp4"), { kind: "video", mediaType: "video/mp4" }), null);
  assert.equal(await locationOf(new File([filmed], "clip.webm"), { kind: "video", mediaType: "video/webm" }), null);
  assert.equal(videoHasLocation(filmed.slice(0, 20)), false, "a cut-off moov is not a position");
});

test("place_upload puts images and videos under Images/ and a PDF at the top level, named for what they are", () => {
  const image = { kind: "image", mediaType: "image/jpeg" };
  assert.equal(placeRefusal("Images/talk.jpg", image), null);
  assert.equal(placeRefusal("Images/talk-2026.jpeg", image), null);
  // Directly in Images/, lowercase and hyphenated, as the site names its images.
  assert.match(placeRefusal("Images/events/talk.jpeg", image), /directly in Images\/, named in lowercase/);
  assert.match(placeRefusal("Images/Talk.jpg", image), /lowercase words joined by hyphens/);
  assert.match(placeRefusal("Images/talk_2026.jpg", image), /lowercase words joined by hyphens/);
  assert.match(placeRefusal("Images/talk.png", image), /must end in \.jpg or \.jpeg/);
  assert.match(placeRefusal("Images/optimized/talk-480.jpg", image), /Prepare media/);
  assert.match(placeRefusal("CSS/talk.jpg", image), /under Images\//);
  assert.match(placeRefusal("Images/my talk.jpg", image), /letters, digits/);
  assert.equal(placeRefusal("Images/clip.mp4", { kind: "video", mediaType: "video/mp4" }), null);
  assert.equal(placeRefusal("talk-slides.pdf", { kind: "pdf", mediaType: "application/pdf" }), null);
  assert.match(placeRefusal("docs/slides.pdf", { kind: "pdf", mediaType: "application/pdf" }), /top level/);
  assert.match(placeRefusal("Images/slides.pdf", { kind: "pdf", mediaType: "application/pdf" }), /top level/);
  assert.match(placeRefusal("docs/notes.md", { kind: "text", mediaType: "text/plain" }), /create/);
  // Too large for the repository, whatever its name.
  assert.equal(placeRefusal("Images/clip.mp4", { kind: "video", mediaType: "video/mp4", size: 50 * 1024 * 1024 }), null);
  assert.match(placeRefusal("Images/clip.mp4", { kind: "video", mediaType: "video/mp4", size: 50 * 1024 * 1024 + 1 }), /over 50 MB/);
});

test("each upload is named in Tom's message with what Claude sees of it", () => {
  assert.equal(
    uploadLine({ id: "u1", name: "talk.jpg", kind: "image", mediaType: "image/jpeg", size: 3_250_000, width: 4032, height: 3024, sent: { width: 2576, height: 1932 }, location: true }),
    "Upload u1: talk.jpg (image/jpeg, 3.1 MB, 4032×3024); you see a copy 2576×1932, and place_upload places the original; it holds GPS location data.",
  );
  assert.equal(
    uploadLine({ id: "u2", name: "clip.mp4", kind: "video", mediaType: "video/mp4", size: 2048, width: 1920, height: 1080, duration: 7.25, frames: 4 }),
    "Upload u2: clip.mp4 (video/mp4, 2 KB, 1920×1080, 7.3 s); you see 4 still frames (one every 2 s or spread over it), not the video.",
  );
});
