import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const VERSION = "17.0.0";
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_UCD_DIRECTORY = process.argv[2];
const RANGE_NAME_PREFIXES = [
  ["Hangul Syllable", "HANGUL SYLLABLE "],
  ["CJK Ideograph", "CJK UNIFIED IDEOGRAPH-"],
  ["Tangut Ideograph", "TANGUT IDEOGRAPH-"],
  ["Jurchen Character", "JURCHEN CHARACTER-"],
  ["Seal Character", "SMALL SEAL CHARACTER-"]
];

async function readUcdFile(name) {
  if (LOCAL_UCD_DIRECTORY) {
    return readFile(path.resolve(LOCAL_UCD_DIRECTORY, name), "utf8");
  }
  const url = "https://www.unicode.org/Public/" + VERSION + "/ucd/" + name;
  const response = await fetch(url);
  if (!response.ok) throw new Error("Unable to download " + url + ": " + response.status);
  return response.text();
}

const [unicodeData, nameAliases, namedSequences] = await Promise.all([
  readUcdFile("UnicodeData.txt"),
  readUcdFile("NameAliases.txt"),
  readUcdFile("NamedSequences.txt")
]);

const names = new Map();
const derivedPrefixes = RANGE_NAME_PREFIXES.map(([, prefix]) => prefix);
const derivedPrefixIds = new Map(derivedPrefixes.map((prefix, index) => [prefix, index]));
const derivedRanges = [];
let openRange;

function addName(name, value, source) {
  const normalized = name.toUpperCase();
  const previous = names.get(normalized);
  if (previous !== undefined && previous !== value) {
    throw new Error("Conflicting Unicode name " + normalized + " from " + source);
  }
  names.set(normalized, value);
}

function addDerivedRange(first, last, prefixId) {
  const previous = derivedRanges.at(-1);
  if (previous && previous[2] === prefixId && previous[1] + 1 === first) {
    previous[1] = last;
  } else {
    derivedRanges.push([first, last, prefixId]);
  }
}

function codePointValue(hex) {
  return String.fromCodePoint(Number.parseInt(hex, 16));
}

for (const line of unicodeData.split(/\r?\n/)) {
  if (line === "") continue;
  const fields = line.split(";");
  const codePointHex = fields[0];
  const name = fields[1];
  if (!codePointHex || !name) throw new Error("Malformed UnicodeData.txt row");
  const codePoint = Number.parseInt(codePointHex, 16);

  if (name.endsWith(", First>")) {
    openRange = {
      first: codePoint,
      name: name.slice(1, name.lastIndexOf(", "))
    };
    continue;
  }
  if (name.endsWith(", Last>")) {
    if (!openRange) throw new Error("UnicodeData.txt has an unmatched Last range");
    const rangeName = name.slice(1, name.lastIndexOf(", "));
    const rangePrefix = RANGE_NAME_PREFIXES.find(([candidate]) => rangeName.startsWith(candidate));
    if (rangePrefix) {
      const prefixId = RANGE_NAME_PREFIXES.indexOf(rangePrefix);
      addDerivedRange(openRange.first, codePoint, prefixId);
    }
    openRange = undefined;
    continue;
  }

  if (name.startsWith("<")) continue;
  if (name.endsWith(codePointHex)) {
    const prefix = name.slice(0, name.length - codePointHex.length);
    let prefixId = derivedPrefixIds.get(prefix);
    if (prefixId === undefined) {
      prefixId = derivedPrefixes.length;
      derivedPrefixes.push(prefix);
      derivedPrefixIds.set(prefix, prefixId);
    }
    addDerivedRange(codePoint, codePoint, prefixId);
    continue;
  }
  addName(name, codePointValue(codePointHex), "UnicodeData.txt");
}

for (const line of nameAliases.split(/\r?\n/)) {
  const content = line.split("#", 1)[0].trim();
  if (!content) continue;
  const [codePointHex, name] = content.split(";").map((part) => part.trim());
  if (!codePointHex || !name) throw new Error("Malformed NameAliases.txt row");
  addName(name, codePointValue(codePointHex), "NameAliases.txt");
}

for (const line of namedSequences.split(/\r?\n/)) {
  const content = line.split("#", 1)[0].trim();
  if (!content) continue;
  const [name, codePoints] = content.split(";").map((part) => part.trim());
  if (!name || !codePoints) throw new Error("Malformed NamedSequences.txt row");
  const value = codePoints.split(/\s+/).map(codePointValue).join("");
  addName(name, value, "NamedSequences.txt");
}

derivedRanges.sort((first, second) => first[0] - second[0]);
const sortedNames = Object.fromEntries([...names].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
const compressedNames = gzipSync(Buffer.from(JSON.stringify(sortedNames), "utf8"), { level: 9, mtime: 0 });
const base64 = compressedNames.toString("base64");
const outputLines = [
  "// Generated from Unicode 17.0.0 UCD data. Run node scripts/generate-python-unicode-names.mjs to regenerate.",
  "// The generated data is covered by UNICODE-DATA-LICENSE.txt.",
  'import { gunzipSync } from "node:zlib";',
  "",
  'export const PYTHON_UNICODE_DATA_VERSION = "' + VERSION + '";',
  "const COMPRESSED_NAME_DATA = ["
];
for (let offset = 0; offset < base64.length; offset += 100) {
  outputLines.push('  "' + base64.slice(offset, offset + 100) + '",');
}
outputLines.push(
  '].join("");',
  "const DERIVED_NAME_PREFIXES = " + JSON.stringify(derivedPrefixes) + " as const;",
  "const DERIVED_NAME_RANGES: readonly (readonly [number, number, number])[] = ["
);
for (const [first, last, prefixId] of derivedRanges) {
  outputLines.push(
    "  [0x" + first.toString(16).toUpperCase() + ", 0x" + last.toString(16).toUpperCase() + ", " + prefixId + "],"
  );
}
outputLines.push(
  "];",
  "",
  "let unicodeNames: Record<string, string> | undefined;",
  "",
  "function getUnicodeNames(): Record<string, string> {",
  "  if (unicodeNames === undefined) {",
  '    unicodeNames = JSON.parse(gunzipSync(Buffer.from(COMPRESSED_NAME_DATA, "base64")).toString("utf8")) as Record<string, string>;',
  "  }",
  "  return unicodeNames;",
  "}",
  "",
  "const HANGUL_PREFIX = DERIVED_NAME_PREFIXES[0];",
  'const HANGUL_LEADING = ["G", "GG", "N", "D", "DD", "R", "M", "B", "BB", "S", "SS", "NG", "J", "JJ", "C", "K", "T", "P", "H"];',
  'const HANGUL_VOWELS = ["A", "AE", "YA", "YAE", "EO", "E", "YEO", "YE", "O", "WA", "WAE", "OE", "YO", "U", "WEO", "WE", "WI", "YU", "EU", "YI", "I"];',
  'const HANGUL_TRAILING = ["", "G", "GG", "GS", "N", "NJ", "NH", "D", "L", "LG", "LM", "LB", "LS", "LT", "LP", "LH", "M", "B", "BS", "S", "SS", "NG", "J", "C", "K", "T", "P", "H"];',
  "",
  "function readSyllablePart(name: string, offset: number, parts: readonly string[]): readonly [number, number] | undefined {",
  "  let matchIndex = -1;",
  "  let matchLength = -1;",
  "  for (let index = 0; index < parts.length; index += 1) {",
  "    const part = parts[index];",
  "    if (part === undefined || part.length <= matchLength || !name.startsWith(part, offset)) continue;",
  "    matchIndex = index;",
  "    matchLength = part.length;",
  "  }",
  "  return matchIndex < 0 ? undefined : [matchIndex, matchLength];",
  "}",
  "",
  "function lookupHangulName(name: string): string | undefined {",
  "  if (!name.startsWith(HANGUL_PREFIX)) return undefined;",
  "  let offset = HANGUL_PREFIX.length;",
  "  const leading = readSyllablePart(name, offset, HANGUL_LEADING);",
  "  if (!leading) return undefined;",
  "  offset += leading[1];",
  "  const vowel = readSyllablePart(name, offset, HANGUL_VOWELS);",
  "  if (!vowel) return undefined;",
  "  offset += vowel[1];",
  "  const trailing = readSyllablePart(name, offset, HANGUL_TRAILING);",
  "  if (!trailing || offset + trailing[1] !== name.length) return undefined;",
  "  const codePoint = 0xAC00 + (leading[0] * HANGUL_VOWELS.length + vowel[0]) * HANGUL_TRAILING.length + trailing[0];",
  "  return String.fromCodePoint(codePoint);",
  "}",
  "",
  "function lookupDerivedName(name: string): string | undefined {",
  "  if (name.startsWith(HANGUL_PREFIX)) return lookupHangulName(name);",
  "  for (let prefixId = 1; prefixId < DERIVED_NAME_PREFIXES.length; prefixId += 1) {",
  "    const prefix = DERIVED_NAME_PREFIXES[prefixId];",
  "    if (prefix === undefined || !name.startsWith(prefix)) continue;",
  "    const hex = name.slice(prefix.length);",
  "    if (!/^[1-9A-F][0-9A-F]{3,5}$/.test(hex)) return undefined;",
  "    const codePoint = Number.parseInt(hex, 16);",
  "    if (codePoint > 0x10FFFF) return undefined;",
  "    for (const [first, last, rangePrefixId] of DERIVED_NAME_RANGES) {",
  "      if (rangePrefixId === prefixId && first <= codePoint && codePoint <= last) {",
  "        return String.fromCodePoint(codePoint);",
  "      }",
  "    }",
  "    return undefined;",
  "  }",
  "  return undefined;",
  "}",
  "",
  "export function lookupPythonUnicodeName(name: string): string | undefined {",
  "  const normalized = name.toUpperCase();",
  "  const derivedName = lookupDerivedName(normalized);",
  "  return derivedName ?? getUnicodeNames()[normalized];",
  "}",
  ""
);

const outputPath = path.join(PROJECT_ROOT, "src/core/python-unicode-names.ts");
await writeFile(outputPath, outputLines.join("\n"), "utf8");
console.log("Generated " + names.size + " Unicode names and " + derivedRanges.length + " derived ranges.");
