// Measures the actual opaque calendar color pairs declared in the token sheet.
import fs from "node:fs";
const css = fs.readFileSync("src/styles.css", "utf8");
const matches = [
  ...css.matchAll(/--event-(confirmed|pending|active|completed)-(bg|ink):\s*(#[a-f0-9]{6})/gi),
];
const linear = (channel) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const luminance = (hex) => {
  const rgb = [1, 3, 5].map((offset) => linear(parseInt(hex.slice(offset, offset + 2), 16) / 255));
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
};
const pairs = new Map();
for (const [index, match] of matches.entries()) {
  const key = `${index < 8 ? "light" : "dark"} ${match[1]}`;
  const colors = pairs.get(key) || {};
  colors[match[2]] = match[3];
  pairs.set(key, colors);
}
let failed = pairs.size !== 8;
for (const [name, colors] of pairs) {
  const values = [luminance(colors.bg), luminance(colors.ink)].sort((a, b) => a - b);
  const ratio = (values[1] + 0.05) / (values[0] + 0.05);
  console.log(`${name}: ${ratio.toFixed(2)}:1 ${ratio >= 4.5 ? "AA" : "FAIL"}`);
  failed ||= ratio < 4.5;
}
process.exitCode = failed ? 1 : 0;
