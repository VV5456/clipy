import { describe, expect, it } from "vitest";
import { readTar, type TarEntry } from "../src/tar.js";

const BLOCK = 512;

interface HeaderFields {
  name: string;
  type?: string;
  prefix?: string;
}

/** Writes `value` into `buf` at `start`, truncated to `len` bytes. */
function put(buf: Buffer, start: number, len: number, value: string) {
  buf.write(value, start, len, "utf8");
}

/** A 512-byte ustar header for a member of `size` bytes, with a valid checksum. */
function header({ name, type = "0", prefix = "" }: HeaderFields, size: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  put(h, 0, 100, name);
  put(h, 100, 8, "0000644\0");
  put(h, 108, 8, "0000000\0");
  put(h, 116, 8, "0000000\0");
  put(h, 124, 12, `${size.toString(8).padStart(11, "0")}\0`);
  put(h, 136, 12, "00000000000\0");
  h[156] = type.charCodeAt(0);
  put(h, 257, 6, "ustar\0");
  put(h, 263, 2, "00");
  put(h, 345, 155, prefix);
  // The checksum is computed with its own field read as spaces.
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  put(h, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

/** One archive member: its header, then its data padded to a whole block. */
function member(fields: HeaderFields, data: Buffer | string = ""): Buffer {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  const padded = Buffer.alloc(Math.ceil(body.length / BLOCK) * BLOCK);
  body.copy(padded);
  return Buffer.concat([header(fields, body.length), padded]);
}

/** Members followed by the two zero blocks that end a tar archive. */
function archive(...members: Buffer[]): Buffer {
  return Buffer.concat([...members, Buffer.alloc(2 * BLOCK)]);
}

/** A pax extended header record: "<len> <key>=<value>\n", where <len> counts itself. */
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let len = rest.length;
  while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
  return `${len}${rest}`;
}

function read(buf: Buffer): { name: string; text: string }[] {
  return [...readTar(buf)].map((e: TarEntry) => ({ name: e.name, text: e.data.toString("utf8") }));
}

describe("readTar", () => {
  it("reads plain ustar files, including data that is not a whole number of blocks", () => {
    const big = "x".repeat(700);
    const entries = [...readTar(archive(member({ name: "model.onnx" }, big), member({ name: "tokens.txt" }, "a b c")))];
    expect(entries.map((e) => e.name)).toEqual(["model.onnx", "tokens.txt"]);
    expect(entries[0].data.length).toBe(700);
    expect(entries[0].data.toString("utf8")).toBe(big);
    expect(entries[1].data.toString("utf8")).toBe("a b c");
  });

  it("reads an empty file", () => {
    expect(read(archive(member({ name: "empty.txt" })))).toEqual([{ name: "empty.txt", text: "" }]);
  });

  it("strips a leading ./ from names", () => {
    expect(read(archive(member({ name: "./tokens.txt" }, "t"), member({ name: "./dir/model.onnx" }, "m")))).toEqual([
      { name: "tokens.txt", text: "t" },
      { name: "dir/model.onnx", text: "m" },
    ]);
  });

  it("joins the ustar prefix field to the name", () => {
    expect(read(archive(member({ name: "tokens.txt", prefix: "sherpa-onnx-model" }, "t")))).toEqual([
      { name: "sherpa-onnx-model/tokens.txt", text: "t" },
    ]);
  });

  it("uses a GNU long name (type L) for the next member only", () => {
    const longName = `${"sherpa-onnx-nemo-parakeet-tdt-ctc-110m-en-int8/".repeat(3)}model.int8.onnx`;
    expect(longName.length).toBeGreaterThan(100);
    const buf = archive(
      member({ name: "././@LongLink", type: "L" }, `${longName}\0`),
      member({ name: longName.slice(0, 100) }, "m"),
      member({ name: "tokens.txt" }, "t"),
    );
    expect(read(buf)).toEqual([
      { name: longName, text: "m" },
      { name: "tokens.txt", text: "t" },
    ]);
  });

  it("uses a pax path record (type x) for the next member only", () => {
    const longName = `${"a-very-long-directory-name/".repeat(5)}model.onnx`;
    const pax = `${paxRecord("mtime", "1700000000.5")}${paxRecord("path", longName)}`;
    const buf = archive(
      member({ name: "PaxHeaders/model.onnx", type: "x" }, pax),
      member({ name: "truncated.onnx" }, "m"),
      member({ name: "tokens.txt" }, "t"),
    );
    expect(read(buf)).toEqual([
      { name: longName, text: "m" },
      { name: "tokens.txt", text: "t" },
    ]);
  });

  it("keeps the member's own name when a pax header has no path record", () => {
    const buf = archive(
      member({ name: "PaxHeaders/model.onnx", type: "x" }, paxRecord("mtime", "1700000000")),
      member({ name: "model.onnx" }, "m"),
    );
    expect(read(buf)).toEqual([{ name: "model.onnx", text: "m" }]);
  });

  it("skips a pax global header (type g) without renaming anything", () => {
    const buf = archive(
      member({ name: "pax_global_header", type: "g" }, paxRecord("path", "global/name.onnx")),
      member({ name: "model.onnx" }, "m"),
    );
    expect(read(buf)).toEqual([{ name: "model.onnx", text: "m" }]);
  });

  it("skips directories and other non-file members", () => {
    const buf = archive(
      member({ name: "model/", type: "5" }),
      member({ name: "model/tokens.txt" }, "t"),
      member({ name: "model/link", type: "2" }),
    );
    expect(read(buf)).toEqual([{ name: "model/tokens.txt", text: "t" }]);
  });

  it("reads regular files whose type is NUL (old tar) or 7 (contiguous)", () => {
    const buf = archive(member({ name: "old.txt", type: "\0" }, "o"), member({ name: "contig.txt", type: "7" }, "c"));
    expect(read(buf)).toEqual([
      { name: "old.txt", text: "o" },
      { name: "contig.txt", text: "c" },
    ]);
  });

  it("stops reading at the first zero block", () => {
    const buf = Buffer.concat([
      member({ name: "first.txt" }, "1"),
      Buffer.alloc(BLOCK),
      member({ name: "after-the-end.txt" }, "2"),
      Buffer.alloc(2 * BLOCK),
    ]);
    expect(read(buf)).toEqual([{ name: "first.txt", text: "1" }]);
  });

  it("reads nothing from an empty archive or a buffer shorter than a block", () => {
    expect(read(archive())).toEqual([]);
    expect(read(Buffer.alloc(100))).toEqual([]);
  });
});
