import assert from "node:assert/strict";
import fs from "node:fs";
import path from "path";
import test from "node:test";
import { fileURLToPath } from "url";

const src = path.dirname(fileURLToPath(import.meta.url));

function isEmojiCp(cp) {
  return (
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2b00 && cp <= 0x2bff) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    cp === 0xfe0f ||
    cp === 0x200d
  );
}

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(js|jsx|css|html|json)$/i.test(name) && !name.endsWith(".test.js")) out.push(full);
  }
  return out;
}

test("frontend UI source does not use decorative emoji characters", () => {
  const hits = [];
  for (const file of walk(src)) {
    const lines = fs.readFileSync(file, "utf8").split(/\n/);
    lines.forEach((line, index) => {
      for (const ch of line) {
        const cp = ch.codePointAt(0);
        if (isEmojiCp(cp)) {
          hits.push(`${path.relative(src, file)}:${index + 1} U+${cp.toString(16).toUpperCase()}`);
          break;
        }
      }
    });
  }
  assert.deepEqual(hits, []);
});
