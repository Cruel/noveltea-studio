import { relative, sep } from "node:path";

export const SAFE_GIT_REF_PATTERN = /^(?:HEAD|[0-9a-fA-F]{7,40})$/;

export function isInsideRoot(rootReal: string, candidatePath: string): boolean {
  const rel = relative(rootReal, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..");
}

export function assertSafeGitRef(refValue: string, label: string): void {
  if (!SAFE_GIT_REF_PATTERN.test(refValue)) {
    throw new Error(
      `Unsafe ${label} "${refValue}": only HEAD or a 7–40 character Git commit SHA is permitted.`,
    );
  }
}

function sliceUtf8ToMaxBytes(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.byteLength <= maxBytes) return buf.toString("utf8");
  // Back off past UTF-8 continuation bytes (0b10xxxxxx) so we never split a code point
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
  notice: string,
): { value: string; truncated: boolean; rawBytes: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { value: text, truncated: false, rawBytes: buf.byteLength };
  }
  const safeMax = Math.max(0, Math.floor(maxBytes));
  const noticeBuf = Buffer.from(notice, "utf8");
  if (noticeBuf.byteLength >= safeMax) {
    return {
      value: sliceUtf8ToMaxBytes(noticeBuf, safeMax),
      truncated: true,
      rawBytes: buf.byteLength,
    };
  }
  const payloadBudget = safeMax - noticeBuf.byteLength;
  return {
    value: sliceUtf8ToMaxBytes(buf, payloadBudget) + notice,
    truncated: true,
    rawBytes: buf.byteLength,
  };
}
