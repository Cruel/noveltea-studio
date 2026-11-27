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

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
  notice: string,
): { value: string; truncated: boolean; rawBytes: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { value: text, truncated: false, rawBytes: buf.byteLength };
  }
  // Back off past UTF-8 continuation bytes (0b10xxxxxx) so we never split a code point
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    value: buf.subarray(0, end).toString("utf8") + notice,
    truncated: true,
    rawBytes: buf.byteLength,
  };
}
