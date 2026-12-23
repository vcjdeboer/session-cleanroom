/** The one SHA-256 helper: file contents, record texts, package lists and short ids all hash the same way. */
import { crypto as stdCrypto } from "jsr:@std/crypto@1";
import { encodeHex } from "jsr:@std/encoding@1/hex";

/** Hex SHA-256 of text, bytes or a stream (a file's `readable`, so large files are not read into memory). */
export async function sha256Hex(
  data: string | Uint8Array | ReadableStream<Uint8Array>,
): Promise<string> {
  const input = typeof data === "string"
    ? new TextEncoder().encode(data)
    : data;
  return encodeHex(
    await stdCrypto.subtle.digest(
      "SHA-256",
      input as BufferSource | AsyncIterable<BufferSource>,
    ),
  );
}

/** A short id: the first 12 hex characters (48 bits) of the SHA-256. */
export async function shortId(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 12);
}
