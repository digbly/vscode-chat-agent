#!/usr/bin/env node
/**
 * Extract UI translation keys from `src/**` into `src/i18n/locales/*.json`.
 *
 * Source strings are the keys: every literal `t(locale, "English source")`
 * call (or `t(this.locale, "...")`, `tFn` is not supported) is collected, the
 * English catalog is rewritten, and each other catalog is pruned to used keys
 * while reporting missing translations. Existing translations are preserved.
 *
 * Usage:
 *   node scripts/extract-i18n.mjs           # update catalogs, print gaps
 *   node scripts/extract-i18n.mjs --check   # fail when any key is missing
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "src");
const localesDir = path.join(srcDir, "i18n", "locales");
const checkOnly = process.argv.includes("--check");
const LOCALES = [
  "en",
  "pl",
  "da",
  "de",
  "pt",
  "cs",
  "es",
  "ru",
  "th",
  "fr",
  "sv",
  "uk",
  "it",
  "ja",
  "zh",
  "nl",
  "ko",
  "vi",
  "no",
  "tr",
  "id",
];

async function collectSourceFiles(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...(await collectSourceFiles(full)));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      result.push(full);
    }
  }
  return result;
}

/** Find literal `t(<locale arg>, "...")` calls and return their keys. */
function extractKeys(source) {
  const keys = [];
  const marker = /(?<![A-Za-z0-9_$.])t\(/g;
  let match;
  while ((match = marker.exec(source)) !== null) {
    let index = match.index + 2; // after "t("
    let depth = 1;
    let sawComma = false;
    while (index < source.length) {
      const ch = source[index];
      if (ch === '"' || ch === "'" || ch === "`") {
        const quote = ch;
        index += 1;
        while (index < source.length) {
          const inner = source[index];
          if (inner === "\\") {
            index += 2;
            continue;
          }
          if (inner === quote) {
            index += 1;
            break;
          }
          index += 1;
        }
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      } else if (ch === "," && depth === 1) {
        sawComma = true;
        index += 1;
        break;
      }
      index += 1;
    }
    if (!sawComma) {
      continue;
    }
    while (index < source.length && /\s/.test(source[index])) {
      index += 1;
    }
    const quote = source[index];
    if (quote !== '"' && quote !== "'") {
      continue;
    }
    index += 1;
    let literal = "";
    let closed = false;
    while (index < source.length) {
      const ch = source[index];
      if (ch === "\\") {
        const next = source[index + 1];
        literal += next === "n" ? "\n" : next === "t" ? "\t" : next ?? "";
        index += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        index += 1;
        break;
      }
      if (ch === "\n") {
        break;
      }
      literal += ch;
      index += 1;
    }
    if (closed && literal.trim()) {
      keys.push(literal);
    }
  }
  return keys;
}

function sortKeys(object) {
  return Object.fromEntries(Object.keys(object).sort((a, b) => a.localeCompare(b)).map((key) => [key, object[key]]));
}

const files = await collectSourceFiles(srcDir);
const found = new Set();
for (const file of files) {
  const source = await readFile(file, "utf8");
  for (const key of extractKeys(source)) {
    found.add(key);
  }
}
// The English source strings already used by the Digbly desktop client are
// valid keys too; the extraction above is the source of truth for this repo.

const parsed = {};
for (const locale of LOCALES) {
  try {
    parsed[locale] = JSON.parse(await readFile(path.join(localesDir, `${locale}.json`), "utf8"));
  } catch {
    parsed[locale] = {};
  }
}

const english = {};
for (const key of [...found].sort((a, b) => a.localeCompare(b))) {
  const existing = parsed.en?.[key];
  english[key] = typeof existing === "string" && existing ? existing : key;
}

const missing = {};
for (const locale of LOCALES) {
  if (locale === "en") {
    continue;
  }
  const catalog = {};
  const absent = [];
  for (const key of Object.keys(english)) {
    const value = parsed[locale]?.[key];
    if (typeof value === "string" && value.length > 0) {
      catalog[key] = value;
    } else {
      absent.push(key);
    }
  }
  missing[locale] = absent;
  if (!checkOnly) {
    await writeFile(path.join(localesDir, `${locale}.json`), `${JSON.stringify(sortKeys(catalog), null, 2)}\n`, "utf8");
  }
}

if (!checkOnly) {
  await writeFile(path.join(localesDir, "en.json"), `${JSON.stringify(sortKeys(english), null, 2)}\n`, "utf8");
}

let totalMissing = 0;
for (const locale of LOCALES) {
  if (locale === "en") {
    continue;
  }
  const count = missing[locale].length;
  totalMissing += count;
  if (count > 0) {
    console.log(`${locale}: ${count} missing`);
  }
}
console.log(`Extracted ${Object.keys(english).length} keys across ${files.length} source files.`);
if (totalMissing > 0) {
  if (checkOnly) {
    console.error(`i18n check failed: ${totalMissing} translations missing.`);
    process.exit(1);
  }
  console.log("Missing translations fall back to English until filled in.");
}
