import assert from "node:assert/strict";
import fs from "node:fs";
import path from "path";
import test from "node:test";
import { fileURLToPath } from "url";

const src = path.dirname(fileURLToPath(import.meta.url));
const main = fs.readFileSync(path.join(src, "main.jsx"), "utf8");
const portal = fs.readFileSync(path.join(src, "components", "PortalLayout.jsx"), "utf8");
const html = fs.readFileSync(path.join(src, "..", "index.html"), "utf8");

test("base stylesheet loads without UI replacement overlays", () => {
  assert.match(main, /import "\.\/index\.css"/);
  assert.doesNotMatch(main, /import "\.\/theme\.css"/);
  assert.doesNotMatch(main, /import "\.\/textUi\.css"/);
  assert.doesNotMatch(main, /import "\.\/design\.css"/);
  assert.match(portal, /import "\.\.\/patientPortalPremium\.css"/);
  assert.doesNotMatch(portal, /import "\.\.\/theme\.css"/);
  assert.doesNotMatch(portal, /import "\.\.\/textUi\.css"/);
  assert.doesNotMatch(portal, /import "\.\.\/design\.css"/);
  assert.equal(fs.existsSync(path.join(src, "theme.css")), false);
  assert.equal(fs.existsSync(path.join(src, "textUi.css")), false);
  assert.equal(fs.existsSync(path.join(src, "design.css")), false);
});

test("original Amethyst document chrome is restored", () => {
  assert.doesNotMatch(html, /family=Inter/);
  assert.match(html, /Playfair\+Display/);
  assert.match(html, /background:\s*#f7f4fa/);
});
