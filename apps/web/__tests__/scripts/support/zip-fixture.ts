import { deflateRawSync } from "node:zlib";

/**
 * A zip of these files: the first entry deflated, the others stored, as
 * Playwright embeds one in its HTML report. With descriptor, each entry's sizes
 * are 0 in its local header and follow its data in a data descriptor (bit 3),
 * as the blob report's zip library writes them (D72): a reader must take them
 * from the central directory.
 */
export function zip(files: Record<string, string>, { descriptor = false } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  Object.entries(files).forEach(([name, text], i) => {
    const raw = Buffer.from(text);
    const method = i === 0 ? 8 : 0;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const flags = descriptor ? 0x0808 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!descriptor) {
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(raw.length, 22);
    }
    local.writeUInt16LE(nameBuf.length, 26);
    const dataDescriptor = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      dataDescriptor.writeUInt32LE(0x08074b50, 0);
      dataDescriptor.writeUInt32LE(data.length, 8);
      dataDescriptor.writeUInt32LE(raw.length, 12);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data, dataDescriptor);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length + dataDescriptor.length;
  });
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, end]);
}

/** A blob report's first line, its metadata, as Playwright 1.65 writes it in report.jsonl (D72). */
export const blobMeta = (current: number, total: number, version = 2) =>
  JSON.stringify({ method: "onBlobReportMetadata", params: { version, userAgent: "Playwright/1.65.2", shard: { current, total }, pathSeparator: "/" } });
