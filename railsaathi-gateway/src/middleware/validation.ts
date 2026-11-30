// Request payload validation: bounded body reads, JSON parsing, and cheap audio checks (magic bytes, and the exact
// duration for WAV and Ogg/Opus from their headers). No transcoding: the Free plan allows 10 ms of CPU per request.
import { GatewayError } from "../errors";

export async function readBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new GatewayError("payload_too_large");
  if (!request.body) return new Uint8Array();
  // Read the stream with a running limit, so a missing or false Content-Length cannot make us buffer a huge body.
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new GatewayError("payload_too_large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("application/json")) throw new GatewayError("invalid_request");
  const bytes = await readBody(request, maxBytes);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new GatewayError("invalid_request");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new GatewayError("invalid_request");
  return value as Record<string, unknown>;
}

// ---- audio ---------------------------------------------------------------------------------------------------------

export type AudioFormat = "webm" | "ogg" | "wav" | "mp4" | "mp3" | "flac" | "aac";

/** Content-Type sent upstream for each sniffed format (all are Deepgram-supported containers). */
export const UPSTREAM_TYPE: Record<AudioFormat, string> = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp4: "audio/mp4",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  aac: "audio/aac",
};

/** Declared Content-Types we accept (parameters such as `;codecs=opus` are ignored) and the format they claim. */
const DECLARED: Record<string, AudioFormat[]> = {
  "audio/webm": ["webm"],
  "video/webm": ["webm"],
  "audio/ogg": ["ogg"],
  "application/ogg": ["ogg"],
  "audio/wav": ["wav"],
  "audio/wave": ["wav"],
  "audio/x-wav": ["wav"],
  "audio/vnd.wave": ["wav"],
  "audio/mp4": ["mp4"],
  "audio/x-m4a": ["mp4"],
  "audio/m4a": ["mp4"],
  "video/mp4": ["mp4"],
  "audio/mpeg": ["mp3"],
  "audio/mp3": ["mp3"],
  "audio/flac": ["flac"],
  "audio/x-flac": ["flac"],
  "audio/aac": ["aac", "mp4"],
};

function ascii(b: Uint8Array, at: number, text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

export function sniffAudio(b: Uint8Array): AudioFormat | null {
  if (b.length < 12) return null;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
  if (ascii(b, 0, "OggS")) return "ogg";
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WAVE")) return "wav";
  if (ascii(b, 4, "ftyp")) return "mp4";
  if (ascii(b, 0, "fLaC")) return "flac";
  if (ascii(b, 0, "ID3")) return "mp3";
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0) return "aac"; // ADTS sync word, layer 0
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) return "mp3"; // MPEG audio frame sync
  return null;
}

/** Validate the declared type against the bytes. Returns the format to forward. */
export function checkAudio(contentType: string | null, bytes: Uint8Array): AudioFormat {
  const declared = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const claims = DECLARED[declared];
  if (!claims) throw new GatewayError("unsupported_audio");
  if (bytes.length < 64) throw new GatewayError("invalid_audio");
  const sniffed = sniffAudio(bytes);
  if (!sniffed || !claims.includes(sniffed)) throw new GatewayError("unsupported_audio");
  return sniffed;
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** Exact duration of PCM WAV from its header, or null when the header is unusual. */
export function wavSeconds(b: Uint8Array): number | null {
  const v = view(b);
  let at = 12;
  let byteRate = 0;
  while (at + 8 <= b.length) {
    const size = v.getUint32(at + 4, true);
    if (ascii(b, at, "fmt ") && at + 16 <= b.length) byteRate = v.getUint32(at + 16, true);
    if (ascii(b, at, "data")) {
      if (!byteRate) return null;
      const available = b.length - (at + 8);
      return Math.min(size, available) / byteRate;
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/** Exact duration of an Ogg Opus stream: last page's granule position minus pre-skip, at 48 kHz. */
export function oggOpusSeconds(b: Uint8Array): number | null {
  const head = b.subarray(0, Math.min(b.length, 512));
  let opusAt = -1;
  for (let i = 0; i + 8 <= head.length; i += 1) {
    if (ascii(head, i, "OpusHead")) {
      opusAt = i;
      break;
    }
  }
  if (opusAt < 0 || opusAt + 12 > b.length) return null;
  const v = view(b);
  const preSkip = v.getUint16(opusAt + 10, true);
  const from = Math.max(0, b.length - 65_536);
  for (let i = b.length - 27; i >= from; i -= 1) {
    if (b[i] === 0x4f && ascii(b, i, "OggS")) {
      const granule = v.getBigUint64(i + 6, true);
      if (granule === 0xffffffffffffffffn) continue; // page with no completed packet
      return Math.max(0, Number(granule) - preSkip) / 48_000;
    }
  }
  return null;
}

/** Validated duration where the container allows it cheaply; null otherwise (WebM/MP4/MP3 are not parsed). */
export function audioSeconds(format: AudioFormat, b: Uint8Array): number | null {
  if (format === "wav") return wavSeconds(b);
  if (format === "ogg") return oggOpusSeconds(b);
  return null;
}
