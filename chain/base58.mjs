// Base58 encoding and strict decoding with no dependencies. Used to check addresses and signatures from untrusted input.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((character, index) => [character, BigInt(index)]));

export function base58Encode(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = '';
  while (value > 0n) { text = ALPHABET[Number(value % 58n)] + text; value /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; text = `1${text}`; }
  return text;
}

// Returns the decoded bytes, or null when the text is not canonical base58 (wrong alphabet, empty, or not a round trip).
export function base58Decode(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 128) return null;
  let value = 0n;
  for (const character of text) {
    const digit = INDEX.get(character);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const body = [];
  while (value > 0n) { body.unshift(Number(value & 255n)); value >>= 8n; }
  let zeros = 0;
  for (const character of text) { if (character !== '1') break; zeros += 1; }
  const bytes = Uint8Array.from([...new Array(zeros).fill(0), ...body]);
  return base58Encode(bytes) === text ? bytes : null;
}

// A Solana address is exactly 32 bytes of canonical base58.
export function isAddress(text) {
  const bytes = base58Decode(text);
  return bytes !== null && bytes.length === 32;
}

// A transaction signature is exactly 64 bytes of canonical base58.
export function isSignature(text) {
  const bytes = base58Decode(text);
  return bytes !== null && bytes.length === 64;
}
