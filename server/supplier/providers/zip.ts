import { SupplierDomainError } from "../error";

/**
 * Minimal ZIP text extraction for supplier delivery files (daxi / lieying
 * ship account packs as txt or zip). cffk has no zip dependency, so this
 * reads the central directory and inflates stored/deflate entries with the
 * platform DecompressionStream. Only text entries are returned.
 */

const MAX_ENTRIES = 1_000;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

export async function unzipTextEntries(bytes: Uint8Array): Promise<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view, bytes.length);
  if (eocd < 0) throw invalidZip();
  const entryCount = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (entryCount > MAX_ENTRIES || directoryOffset >= bytes.length) throw invalidZip();

  const parts: string[] = [];
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) throw invalidZip();
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/") || uncompressedSize === 0) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES) throw invalidZip();
    const data = await readEntryData(bytes, view, localOffset, method, compressedSize);
    const text = new TextDecoder().decode(data).trim();
    if (text) parts.push(text);
  }
  return parts.join("\n\n");
}

function findEndOfCentralDirectory(view: DataView, length: number): number {
  const minOffset = Math.max(0, length - 22 - 65_535);
  for (let offset = length - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset;
  }
  return -1;
}

async function readEntryData(
  bytes: Uint8Array,
  view: DataView,
  localOffset: number,
  method: number,
  compressedSize: number,
): Promise<Uint8Array> {
  if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) throw invalidZip();
  const nameLength = view.getUint16(localOffset + 26, true);
  const extraLength = view.getUint16(localOffset + 28, true);
  const start = localOffset + 30 + nameLength + extraLength;
  const compressed = bytes.subarray(start, start + compressedSize);
  if (compressed.byteLength !== compressedSize) throw invalidZip();
  if (method === 0) return compressed;
  if (method !== 8) throw invalidZip();
  const stream = new Blob([compressed as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const inflated = new Uint8Array(await new Response(stream).arrayBuffer());
  if (inflated.byteLength > MAX_ENTRY_BYTES) throw invalidZip();
  return inflated;
}

function invalidZip(): SupplierDomainError {
  return new SupplierDomainError("invalid_supplier_response", 502, "Supplier delivery file is not a readable zip", "uncertain");
}
