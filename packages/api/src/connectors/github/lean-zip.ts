import * as fs from 'fs';
import * as zlib from 'zlib';

/**
 * The small part of a zip archive the artifact parsers need. `adm-zip`
 * objects satisfy it too, which keeps the parsers testable with either.
 */
export interface ZipArchiveEntry {
  entryName: string;
  isDirectory: boolean;
  getData(): Buffer;
}

export interface ZipArchive {
  getEntries(): ZipArchiveEntry[];
}

const SIG_LOCAL_HEADER = 0x04034b50;
const SIG_CENTRAL_HEADER = 0x02014b50;
const SIG_END_OF_CENTRAL_DIR = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_END_OF_CENTRAL_DIR = 0x06064b50;

const END_RECORD_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;
const ZIP64_LOCATOR_SIZE = 20;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;

type ByteSource = {
  size: number;
  read(position: number, length: number): Buffer;
  close(): void;
};

class LeanZipEntry implements ZipArchiveEntry {
  constructor(
    private readonly archive: LeanZip,
    readonly entryName: string,
    readonly method: number,
    readonly encrypted: boolean,
    readonly compressedSize: number,
    readonly size: number,
    readonly localHeaderOffset: number,
  ) {}

  get isDirectory(): boolean {
    return this.entryName.endsWith('/');
  }

  getData(): Buffer {
    return this.archive.readEntry(this);
  }
}

/**
 * Read-only zip reader for CI artifacts.
 *
 * Listing an archive costs one small object per entry, and file content is
 * read and inflated only when a parser asks for it. `adm-zip` builds a heavy
 * object per entry up front: a 52 MB artifact with 17,800 files (Gradle HTML
 * test reports) needed about 345 MB of heap just to be listed, which took
 * the API process down.
 *
 * Supports stored and deflated entries, and zip64 archives. Encrypted
 * entries and other compression methods throw from `getData()`.
 */
export class LeanZip implements ZipArchive {
  /** Largest single file `getData()` will unpack. Parsers skip what throws. */
  static readonly MAX_ENTRY_BYTES = 64 * 1024 * 1024;

  private readonly entries: LeanZipEntry[];

  private constructor(private readonly source: ByteSource) {
    this.entries = this.readCentralDirectory();
  }

  static fromBuffer(buffer: Buffer): LeanZip {
    return new LeanZip({
      size: buffer.length,
      read: (position, length) => buffer.subarray(position, position + length),
      close: () => undefined,
    });
  }

  /** Reads from disk on demand. Call `close()` when done. */
  static fromFile(filePath: string): LeanZip {
    const fd = fs.openSync(filePath, 'r');
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    };
    try {
      return new LeanZip({
        size: fs.fstatSync(fd).size,
        read: (position, length) => {
          const out = Buffer.allocUnsafe(length);
          let done = 0;
          while (done < length) {
            const n = fs.readSync(fd, out, done, length - done, position + done);
            if (n === 0) break;
            done += n;
          }
          return done === length ? out : out.subarray(0, done);
        },
        close,
      });
    } catch (error) {
      close();
      throw error;
    }
  }

  getEntries(): ZipArchiveEntry[] {
    return this.entries;
  }

  close(): void {
    this.source.close();
  }

  /** @internal Used by entries; not part of the archive interface. */
  readEntry(entry: LeanZipEntry): Buffer {
    if (entry.encrypted) {
      throw new Error(`Zip entry is encrypted: ${entry.entryName}`);
    }
    if (entry.size > LeanZip.MAX_ENTRY_BYTES || entry.compressedSize > LeanZip.MAX_ENTRY_BYTES) {
      throw new Error(
        `Zip entry is too large to unpack (${entry.size} bytes): ${entry.entryName}`,
      );
    }

    const header = this.source.read(entry.localHeaderOffset, 30);
    if (header.length < 30 || header.readUInt32LE(0) !== SIG_LOCAL_HEADER) {
      throw new Error(`Bad local header for zip entry: ${entry.entryName}`);
    }
    const dataStart = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const raw = this.source.read(dataStart, entry.compressedSize);
    if (raw.length !== entry.compressedSize) {
      throw new Error(`Zip entry is cut off: ${entry.entryName}`);
    }

    if (entry.method === METHOD_STORED) return raw;
    if (entry.method === METHOD_DEFLATED) {
      // Bound the output as well: the declared size is not trusted.
      return zlib.inflateRawSync(raw, { maxOutputLength: LeanZip.MAX_ENTRY_BYTES });
    }
    throw new Error(`Unsupported zip compression method ${entry.method}: ${entry.entryName}`);
  }

  private readCentralDirectory(): LeanZipEntry[] {
    const { entryCount, directorySize, directoryOffset } = this.locateCentralDirectory();
    if (directoryOffset + directorySize > this.source.size) {
      throw new Error('Invalid zip: central directory is outside the file');
    }

    const directory = this.source.read(directoryOffset, directorySize);
    const entries: LeanZipEntry[] = [];
    let pos = 0;

    while (pos + 46 <= directory.length && entries.length < entryCount) {
      if (directory.readUInt32LE(pos) !== SIG_CENTRAL_HEADER) {
        throw new Error('Invalid zip: bad central directory record');
      }
      const flags = directory.readUInt16LE(pos + 8);
      const method = directory.readUInt16LE(pos + 10);
      let compressedSize = directory.readUInt32LE(pos + 20);
      let size = directory.readUInt32LE(pos + 24);
      const nameLength = directory.readUInt16LE(pos + 28);
      const extraLength = directory.readUInt16LE(pos + 30);
      const commentLength = directory.readUInt16LE(pos + 32);
      let localHeaderOffset = directory.readUInt32LE(pos + 42);

      const nameStart = pos + 46;
      const extraStart = nameStart + nameLength;
      const next = extraStart + extraLength + commentLength;
      if (next > directory.length) {
        throw new Error('Invalid zip: central directory record is cut off');
      }
      const entryName = directory.toString('utf8', nameStart, extraStart);

      if (size === U32_MAX || compressedSize === U32_MAX || localHeaderOffset === U32_MAX) {
        // zip64 extra field: 8-byte values, present only for the fields that
        // overflowed, in this fixed order.
        let p = extraStart;
        const extraEnd = extraStart + extraLength;
        while (p + 4 <= extraEnd) {
          const id = directory.readUInt16LE(p);
          const len = directory.readUInt16LE(p + 2);
          let q = p + 4;
          if (id === 0x0001) {
            if (size === U32_MAX && q + 8 <= extraEnd) { size = this.readUInt64(directory, q); q += 8; }
            if (compressedSize === U32_MAX && q + 8 <= extraEnd) { compressedSize = this.readUInt64(directory, q); q += 8; }
            if (localHeaderOffset === U32_MAX && q + 8 <= extraEnd) { localHeaderOffset = this.readUInt64(directory, q); }
            break;
          }
          p += 4 + len;
        }
      }

      entries.push(
        new LeanZipEntry(this, entryName, method, (flags & 0x1) !== 0, compressedSize, size, localHeaderOffset),
      );
      pos = next;
    }

    return entries;
  }

  private locateCentralDirectory(): { entryCount: number; directorySize: number; directoryOffset: number } {
    const size = this.source.size;
    if (size < END_RECORD_SIZE) throw new Error('Invalid zip: file is too small');

    const tailLength = Math.min(size, END_RECORD_SIZE + MAX_COMMENT_SIZE);
    const tailStart = size - tailLength;
    const tail = this.source.read(tailStart, tailLength);

    let endPos = -1;
    for (let i = tail.length - END_RECORD_SIZE; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_END_OF_CENTRAL_DIR) {
        endPos = i;
        break;
      }
    }
    if (endPos < 0) throw new Error('Invalid zip: end of central directory not found');

    let entryCount = tail.readUInt16LE(endPos + 10);
    let directorySize = tail.readUInt32LE(endPos + 12);
    let directoryOffset = tail.readUInt32LE(endPos + 16);

    if (entryCount === U16_MAX || directorySize === U32_MAX || directoryOffset === U32_MAX) {
      const locatorPos = tailStart + endPos - ZIP64_LOCATOR_SIZE;
      const locator = locatorPos >= 0 ? this.source.read(locatorPos, ZIP64_LOCATOR_SIZE) : Buffer.alloc(0);
      if (locator.length === ZIP64_LOCATOR_SIZE && locator.readUInt32LE(0) === SIG_ZIP64_LOCATOR) {
        const record = this.source.read(this.readUInt64(locator, 8), 56);
        if (record.length < 56 || record.readUInt32LE(0) !== SIG_ZIP64_END_OF_CENTRAL_DIR) {
          throw new Error('Invalid zip: bad zip64 end of central directory');
        }
        entryCount = this.readUInt64(record, 32);
        directorySize = this.readUInt64(record, 40);
        directoryOffset = this.readUInt64(record, 48);
      }
    }

    return { entryCount, directorySize, directoryOffset };
  }

  private readUInt64(buffer: Buffer, offset: number): number {
    const value = buffer.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Invalid zip: 64-bit value is out of range');
    }
    return Number(value);
  }
}
