// Read WOFF2 metadata without modifying or reconstructing the font.
import fs from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";
const file = fs.readFileSync(process.argv[2]);
if (file.toString("ascii", 0, 4) !== "wOF2") throw new Error("Expected WOFF2");
// Use the specification's fixed tag order (space-separated except padded tags).
const known = [
  "cmap",
  "head",
  "hhea",
  "hmtx",
  "maxp",
  "name",
  "OS/2",
  "post",
  "cvt ",
  "fpgm",
  "glyf",
  "loca",
  "prep",
  "CFF ",
  "VORG",
  "EBDT",
  "EBLC",
  "gasp",
  "hdmx",
  "kern",
  "LTSH",
  "PCLT",
  "VDMX",
  "vhea",
  "vmtx",
  "BASE",
  "GDEF",
  "GPOS",
  "GSUB",
  "EBSC",
  "JSTF",
  "MATH",
  "CBDT",
  "CBLC",
  "COLR",
  "CPAL",
  "SVG ",
  "sbix",
  "acnt",
  "avar",
  "bdat",
  "bloc",
  "bsln",
  "cvar",
  "fdsc",
  "feat",
  "fmtx",
  "fvar",
  "gvar",
  "hsty",
  "just",
  "lcar",
  "mort",
  "morx",
  "opbd",
  "prop",
  "trak",
  "Zapf",
  "Silf",
  "Glat",
  "Gloc",
  "Feat",
  "Sill",
];
let cursor = 48;
let offset = 0;
const uint = () => {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = file[cursor++];
    value = value * 128 + (byte & 127);
    if (!(byte & 128)) return value;
  }
  throw new Error("Invalid length");
};
const tables = [];
for (let i = 0; i < file.readUInt16BE(12); i++) {
  const flags = file[cursor++];
  const tag =
    (flags & 63) === 63 ? file.toString("ascii", cursor, (cursor += 4)) : known[flags & 63];
  const length = uint();
  const version = flags >> 6;
  const transformed = ["glyf", "loca"].includes(tag) ? version !== 3 : version !== 0;
  const stored = transformed ? uint() : length;
  tables.push({ tag, offset, length: stored });
  offset += stored;
}
const data = brotliDecompressSync(file.subarray(cursor, cursor + file.readUInt32BE(20)));
const table = (tag) => {
  const found = tables.find((entry) => entry.tag === tag);
  return found ? data.subarray(found.offset, found.offset + found.length) : null;
};
const name = table("name");
const names = {};
if (name) {
  for (let i = 0; i < name.readUInt16BE(2); i++) {
    const p = 6 + i * 12;
    const platform = name.readUInt16BE(p);
    const id = name.readUInt16BE(p + 6);
    if (![0, 1, 5, 13, 14].includes(id)) continue;
    const bytes = Buffer.from(
      name.subarray(
        name.readUInt16BE(4) + name.readUInt16BE(p + 10),
        name.readUInt16BE(4) + name.readUInt16BE(p + 10) + name.readUInt16BE(p + 8),
      ),
    );
    names[id] =
      platform === 0 || platform === 3 ? bytes.swap16().toString("utf16le") : bytes.toString();
  }
}
const axes = [];
const fvar = table("fvar");
if (fvar) {
  for (let i = 0; i < fvar.readUInt16BE(8); i++) {
    const p = fvar.readUInt16BE(4) + i * fvar.readUInt16BE(10);
    axes.push({
      tag: fvar.toString("ascii", p, p + 4),
      min: fvar.readInt32BE(p + 4) / 65536,
      max: fvar.readInt32BE(p + 12) / 65536,
    });
  }
}
console.log(
  JSON.stringify(
    { bytes: file.length, sha256: createHash("sha256").update(file).digest("hex"), names, axes },
    null,
    2,
  ),
);
