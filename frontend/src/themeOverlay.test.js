import assert from "node:assert/strict";
import fs from "node:fs";
import path from "path";
import test from "node:test";
import { fileURLToPath } from "url";

const src = path.dirname(fileURLToPath(import.meta.url));
const theme = fs.readFileSync(path.join(src, "theme.css"), "utf8");
const main = fs.readFileSync(path.join(src, "main.jsx"), "utf8");
const portal = fs.readFileSync(path.join(src, "components", "PortalLayout.jsx"), "utf8");
const html = fs.readFileSync(path.join(src, "..", "index.html"), "utf8");

test("presentation overlay is loaded after the base stylesheet", () => {
  assert.match(main, /import "\.\/index\.css"/);
  assert.match(main, /import "\.\/theme\.css"/);
  assert.ok(main.indexOf('import "./index.css"') < main.indexOf('import "./theme.css"'));
  assert.match(portal, /import "\.\.\/patientPortalPremium\.css"/);
  assert.match(portal, /import "\.\.\/theme\.css"/);
  assert.ok(portal.indexOf("patientPortalPremium.css") < portal.indexOf('import "../theme.css"'));
});

test("Amethyst overlay keeps Inter, focus rings, 44px controls, and reduced motion", () => {
  assert.match(html, /fonts\.googleapis\.com\/css2\?family=Inter/);
  assert.match(theme, /prefers-reduced-motion:\s*reduce/);
  assert.match(theme, /min-height:\s*44px/);
  assert.match(theme, /--focus-ring/);
  assert.match(theme, /\.portal-nav__link\.is-active/);
  assert.match(theme, /@media \(max-width: 390px\)/);
});
