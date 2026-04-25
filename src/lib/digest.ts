import { createHash } from "node:crypto";

/**
 * Compute the SHA-256 digest of the given bytes, formatted as the
 * RFC v0.2.0 `sha256:{64-hex}` digest string.
 */
export function computeSha256(
  bytes: Uint8Array | string
): `sha256:${string}` {
  const hex = createHash("sha256").update(bytes).digest("hex");
  return `sha256:${hex}`;
}
