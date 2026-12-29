/**
 * Source domains are stored base64-encoded instead of as plain text so they
 * do not show up in bundle searches, and can be rotated in one place if the
 * site moves to a new domain.
 */
export function decodeUrl(encoded: string): string {
  const decoded = Application.base64Decode(encoded);
  if (typeof decoded !== "string" || !decoded.startsWith("http")) {
    throw new Error(`Failed to decode URL: ${encoded}`);
  }
  return decoded;
}

export function encodeUrl(url: string): string {
  const encoded = Application.base64Encode(url);
  if (typeof encoded !== "string") {
    throw new Error(`Failed to encode URL: ${url}`);
  }
  return encoded;
}
