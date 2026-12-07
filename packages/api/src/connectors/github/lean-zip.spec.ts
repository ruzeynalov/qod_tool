import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import AdmZip from 'adm-zip';
import { LeanZip } from './lean-zip';

function sampleZip(): Buffer {
  const zip = new AdmZip();
  zip.addFile('reports/', Buffer.alloc(0));
  zip.addFile('reports/a-result.json', Buffer.from(JSON.stringify({ name: 'a', status: 'passed' })));
  zip.addFile('reports/junit.xml', Buffer.from('<testsuite><testcase name="t"/></testsuite>'));
  zip.addFile('reports/наïve ✓.txt', Buffer.from('unicode name'));
  zip.addFile('big.txt', Buffer.from('x'.repeat(200_000)));
  return zip.toBuffer();
}

/** One central directory record plus its local header and data. */
function rawEntry(opts: {
  name: string;
  data: Buffer;
  method: number;
  stored: Buffer;
  flags?: number;
  offset: number;
}): { local: Buffer; central: Buffer } {
  const name = Buffer.from(opts.name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(opts.flags ?? 0, 6);
  local.writeUInt16LE(opts.method, 8);
  local.writeUInt32LE(opts.stored.length, 18);
  local.writeUInt32LE(opts.data.length, 22);
  local.writeUInt16LE(name.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(opts.flags ?? 0, 8);
  central.writeUInt16LE(opts.method, 10);
  central.writeUInt32LE(opts.stored.length, 20);
  central.writeUInt32LE(opts.data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(opts.offset, 42);

  return {
    local: Buffer.concat([local, name, opts.stored]),
    central: Buffer.concat([central, name]),
  };
}

function endRecord(count: number, directorySize: number, directoryOffset: number): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(directoryOffset, 16);
  return end;
}

describe('LeanZip', () => {
  it('lists the same entries as adm-zip and returns the same content', () => {
    const buffer = sampleZip();
    const expected = new AdmZip(buffer).getEntries();
    const actual = LeanZip.fromBuffer(buffer).getEntries();

    expect(actual.map((e) => e.entryName)).toEqual(expected.map((e) => e.entryName));
    expect(actual.map((e) => e.isDirectory)).toEqual(expected.map((e) => e.isDirectory));
    for (let i = 0; i < expected.length; i++) {
      if (expected[i].isDirectory) continue;
      expect(actual[i].getData().equals(expected[i].getData())).toBe(true);
    }
  });

  it('reads a zip from disk on demand and releases the file on close', () => {
    const file = path.join(os.tmpdir(), `lean-zip-spec-${process.pid}.zip`);
    fs.writeFileSync(file, sampleZip());
    try {
      const zip = LeanZip.fromFile(file);
      const entry = zip.getEntries().find((e) => e.entryName === 'big.txt')!;
      expect(entry.getData().toString('utf8')).toBe('x'.repeat(200_000));
      zip.close();
      zip.close(); // closing twice is harmless
      expect(() => entry.getData()).toThrow();
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('reads stored (uncompressed) entries', () => {
    const data = Buffer.from('plain text');
    const { local, central } = rawEntry({ name: 'stored.txt', data, method: 0, stored: data, offset: 0 });
    const zip = LeanZip.fromBuffer(Buffer.concat([local, central, endRecord(1, central.length, local.length)]));

    expect(zip.getEntries()).toHaveLength(1);
    expect(zip.getEntries()[0].getData().toString('utf8')).toBe('plain text');
  });

  it('finds the directory when the archive ends with a comment', () => {
    const data = Buffer.from('<testsuite/>');
    const deflated = zlib.deflateRawSync(data);
    const { local, central } = rawEntry({ name: 'r.xml', data, method: 8, stored: deflated, offset: 0 });
    const end = endRecord(1, central.length, local.length);
    const comment = Buffer.from('uploaded by ci');
    end.writeUInt16LE(comment.length, 20);
    const zip = LeanZip.fromBuffer(Buffer.concat([local, central, end, comment]));

    expect(zip.getEntries()[0].getData().toString('utf8')).toBe('<testsuite/>');
  });

  it('lists many entries without reading their content', () => {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    const data = Buffer.from('<html/>');
    for (let i = 0; i < 20_000; i++) {
      const { local, central } = rawEntry({ name: `reports/classes/Test${i}.html`, data, method: 0, stored: data, offset });
      locals.push(local);
      centrals.push(central);
      offset += local.length;
    }
    const directory = Buffer.concat(centrals);
    const zip = LeanZip.fromBuffer(Buffer.concat([...locals, directory, endRecord(20_000, directory.length, offset)]));

    const entries = zip.getEntries();
    expect(entries).toHaveLength(20_000);
    expect(entries[19_999].entryName).toBe('reports/classes/Test19999.html');
    expect(entries[19_999].getData().toString('utf8')).toBe('<html/>');
  });

  it('reads zip64 sizes and offsets from the extra field', () => {
    const data = Buffer.from('zip64 content');
    const { local, central } = rawEntry({ name: 'z.txt', data, method: 0, stored: data, offset: 0 });

    // Mark all three values as overflowed and move them to a zip64 extra field.
    central.writeUInt32LE(0xffffffff, 20);
    central.writeUInt32LE(0xffffffff, 24);
    central.writeUInt32LE(0xffffffff, 42);
    const extra = Buffer.alloc(28);
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(24, 2);
    extra.writeBigUInt64LE(BigInt(data.length), 4); // uncompressed size
    extra.writeBigUInt64LE(BigInt(data.length), 12); // compressed size
    extra.writeBigUInt64LE(BigInt(0), 20); // local header offset
    central.writeUInt16LE(extra.length, 30);
    const directory = Buffer.concat([central, extra]);

    const zip64End = Buffer.alloc(56);
    zip64End.writeUInt32LE(0x06064b50, 0);
    zip64End.writeBigUInt64LE(BigInt(1), 24);
    zip64End.writeBigUInt64LE(BigInt(1), 32);
    zip64End.writeBigUInt64LE(BigInt(directory.length), 40);
    zip64End.writeBigUInt64LE(BigInt(local.length), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(local.length + directory.length), 8);
    locator.writeUInt32LE(1, 16);

    const zip = LeanZip.fromBuffer(
      Buffer.concat([local, directory, zip64End, locator, endRecord(0xffff, 0xffffffff, 0xffffffff)]),
    );

    expect(zip.getEntries()).toHaveLength(1);
    expect(zip.getEntries()[0].getData().toString('utf8')).toBe('zip64 content');
  });

  it('refuses entries it cannot unpack, without failing the listing', () => {
    const data = Buffer.from('secret');
    const encrypted = rawEntry({ name: 'enc.txt', data, method: 0, stored: data, flags: 0x1, offset: 0 });
    const odd = rawEntry({ name: 'odd.txt', data, method: 12, stored: data, offset: encrypted.local.length });
    const directory = Buffer.concat([encrypted.central, odd.central]);
    const zip = LeanZip.fromBuffer(
      Buffer.concat([
        encrypted.local,
        odd.local,
        directory,
        endRecord(2, directory.length, encrypted.local.length + odd.local.length),
      ]),
    );

    const [first, second] = zip.getEntries();
    expect(() => first.getData()).toThrow(/encrypted/);
    expect(() => second.getData()).toThrow(/Unsupported zip compression method 12/);
  });

  it('refuses an entry that declares more than the size limit', () => {
    const data = Buffer.from('small');
    const { local, central } = rawEntry({ name: 'huge.json', data, method: 0, stored: data, offset: 0 });
    central.writeUInt32LE(LeanZip.MAX_ENTRY_BYTES + 1, 24);
    const zip = LeanZip.fromBuffer(Buffer.concat([local, central, endRecord(1, central.length, local.length)]));

    expect(() => zip.getEntries()[0].getData()).toThrow(/too large/);
  });

  it('rejects data that is not a zip archive', () => {
    expect(() => LeanZip.fromBuffer(Buffer.from('not a zip'))).toThrow(/Invalid zip/);
    expect(() => LeanZip.fromBuffer(Buffer.alloc(4096, 1))).toThrow(/end of central directory not found/);
  });
});
