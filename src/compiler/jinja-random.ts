import { randomBytes } from "node:crypto";
import { DbtError } from "../core/errors.js";

export const dbtRandomSeedArgument = "__dbtRandomSeed";

export interface DbtRandomCall {
  arguments: unknown[];
  seed: unknown;
}

export interface DbtLoremResult {
  text: string;
  html: boolean;
}

const U32_MASK = 0xffff_ffffn;
const U64_MASK = 0xffff_ffff_ffff_ffffn;
const U64_RANGE = 1n << 64n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

function jinjaCallSeed(context: unknown): unknown {
  if (typeof context !== "object" || context === null) return undefined;
  const lookup = (context as { lookup?: unknown }).lookup;
  return typeof lookup === "function" ? (lookup as (name: string) => unknown).call(context, "RAND_SEED") : undefined;
}

export function extractDbtRandomCall(args: unknown[], context: unknown): DbtRandomCall {
  const last = args.at(-1);
  if (typeof last === "object" && last !== null && !Array.isArray(last) && Object.hasOwn(last, dbtRandomSeedArgument)) {
    return { arguments: args.slice(0, -1), seed: (last as Record<string, unknown>)[dbtRandomSeedArgument] };
  }
  return { arguments: args, seed: jinjaCallSeed(context) };
}

function seedAsU64(value: unknown): bigint | undefined {
  let seed: bigint;
  if (typeof value === "bigint") seed = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) seed = BigInt(value);
  else return undefined;
  return seed >= 0n && seed <= U64_MASK ? seed : undefined;
}

function integer(value: unknown, name: string): bigint {
  let result: bigint;
  if (typeof value === "bigint") result = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) result = BigInt(value);
  else throw new DbtError(`${name} must be an integer`, { code: "INVALID_JINJA_ARGUMENT" });
  if (result < I64_MIN || result > I64_MAX) throw new DbtError(`${name} must fit in a signed 64-bit integer`, { code: "INVALID_JINJA_ARGUMENT" });
  return result;
}

function seededRandom(seedValue: bigint): (start: bigint, end: bigint) => bigint {
  let state = seedValue;
  const seedBytes: number[] = [];
  for (let index = 0; index < 32; index += 4) {
    state = BigInt.asUintN(64, state * 6364136223846793005n + 11634580027462260723n);
    const xorshifted = Number((((state >> 18n) ^ state) >> 27n) & U32_MASK);
    const rotation = Number(state >> 59n);
    const word = ((xorshifted >>> rotation) | (xorshifted << ((32 - rotation) & 31))) >>> 0;
    seedBytes.push(word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff);
  }
  const words = Array.from({ length: 4 }, (_unused, index) => {
    let word = 0n;
    for (let byte = 0; byte < 8; byte += 1) word |= BigInt(seedBytes[index * 8 + byte]!) << BigInt(byte * 8);
    return word;
  });
  if (words.every((word) => word === 0n)) return seededRandom(0n);

  const rotateLeft = (value: bigint, shift: bigint): bigint => BigInt.asUintN(64, (value << shift) | (value >> (64n - shift)));
  const nextU64 = (): bigint => {
    const result = BigInt.asUintN(64, rotateLeft(BigInt.asUintN(64, words[0]! + words[3]!), 23n) + words[0]!);
    const temporary = BigInt.asUintN(64, words[1]! << 17n);
    words[2] = BigInt.asUintN(64, words[2]! ^ words[0]!);
    words[3] = BigInt.asUintN(64, words[3]! ^ words[1]!);
    words[1] = BigInt.asUintN(64, words[1]! ^ words[2]!);
    words[0] = BigInt.asUintN(64, words[0]! ^ words[3]!);
    words[2] = BigInt.asUintN(64, words[2]! ^ temporary);
    words[3] = rotateLeft(words[3]!, 45n);
    return result;
  };

  return (start, end) => {
    if (end <= start) throw new DbtError("random range must have an upper bound greater than its lower bound", { code: "INVALID_JINJA_ARGUMENT" });
    const range = end - start;
    if (range >= U64_RANGE) return start + BigInt.asIntN(64, nextU64());
    const rangeU64 = BigInt.asUintN(64, range);
    const leadingZeros = 64 - rangeU64.toString(2).length;
    const zone = BigInt.asUintN(64, (rangeU64 << BigInt(leadingZeros)) - 1n);
    while (true) {
      const value = nextU64();
      const product = value * rangeU64;
      const high = product >> 64n;
      const low = product & U64_MASK;
      if (low <= zone) return start + high;
    }
  };
}

function entropyRandom(): (start: bigint, end: bigint) => bigint {
  return (start, end) => {
    if (end <= start) throw new DbtError("random range must have an upper bound greater than its lower bound", { code: "INVALID_JINJA_ARGUMENT" });
    const range = end - start;
    const bits = (range - 1n).toString(2).length;
    const bytes = Math.ceil(bits / 8);
    const mask = bits === 0 ? 0n : (1n << BigInt(bits)) - 1n;
    while (true) {
      let value = 0n;
      for (const [index, byte] of randomBytes(bytes).entries()) value |= BigInt(byte) << BigInt(index * 8);
      value &= mask;
      if (value < range) return start + value;
    }
  };
}

function createRandom(seed: unknown): (start: bigint, end: bigint) => bigint {
  const normalizedSeed = seedAsU64(seed);
  return normalizedSeed === undefined ? entropyRandom() : seededRandom(normalizedSeed);
}

function returnInteger(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

export function dbtRandomChoice(value: unknown, seed: unknown): unknown {
  let values: unknown[];
  if (Array.isArray(value)) values = value;
  else if (typeof value === "string") values = [...value];
  else if (value instanceof Set) values = [...value];
  else if (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Map) &&
    typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function"
  )
    values = [...(value as Iterable<unknown>)];
  else throw new DbtError("can only select random elements from sequences", { code: "INVALID_JINJA_ARGUMENT" });
  const index = createRandom(seed)(0n, BigInt(values.length));
  return values[Number(index)];
}

export function dbtRandomRange(arguments_: unknown[], seed: unknown): number | bigint {
  const last = arguments_.at(-1);
  const keywordObject =
    typeof last === "object" && last !== null && !Array.isArray(last) && Object.hasOwn(last, "__keywords") ? (last as Record<string, unknown>) : undefined;
  const positional = keywordObject ? arguments_.slice(0, -1) : arguments_;
  const keywords = keywordObject ? { ...keywordObject } : {};
  delete keywords.__keywords;
  const unexpected = Object.keys(keywords).find((key) => key !== "n" && key !== "m");
  if (unexpected) throw new DbtError(`randrange() received an unexpected keyword argument ${JSON.stringify(unexpected)}`, { code: "INVALID_JINJA_ARGUMENT" });
  if (positional.length > 2) throw new DbtError("randrange() accepts one or two integer arguments", { code: "INVALID_JINJA_ARGUMENT" });
  if ((positional.length > 0 && Object.hasOwn(keywords, "n")) || (positional.length > 1 && Object.hasOwn(keywords, "m"))) {
    throw new DbtError("randrange() received an argument more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const startValue = positional.length > 0 ? positional[0] : keywords.n;
  const endValue = positional.length > 1 ? positional[1] : keywords.m;
  if (startValue === undefined) throw new DbtError("randrange() requires an upper bound", { code: "INVALID_JINJA_ARGUMENT" });
  const start = endValue === undefined ? 0n : integer(startValue, "randrange lower bound");
  const end = integer(endValue === undefined ? startValue : endValue, "randrange upper bound");
  return returnInteger(createRandom(seed)(start, end));
}

const LIPSUM_WORDS = [
  "a",
  "ac",
  "accumsan",
  "ad",
  "adipiscing",
  "aenean",
  "aliquam",
  "aliquet",
  "amet",
  "ante",
  "aptent",
  "arcu",
  "at",
  "auctor",
  "augue",
  "bibendum",
  "blandit",
  "class",
  "commodo",
  "condimentum",
  "congue",
  "consectetuer",
  "consequat",
  "conubia",
  "convallis",
  "cras",
  "cubilia",
  "cum",
  "curabitur",
  "curae",
  "cursus",
  "dapibus",
  "diam",
  "dictum",
  "dictumst",
  "dignissim",
  "dis",
  "dolor",
  "donec",
  "dui",
  "duis",
  "egestas",
  "eget",
  "eleifend",
  "elementum",
  "elit",
  "enim",
  "erat",
  "eros",
  "est",
  "et",
  "etiam",
  "eu",
  "euismod",
  "facilisi",
  "facilisis",
  "fames",
  "faucibus",
  "felis",
  "fermentum",
  "feugiat",
  "fringilla",
  "fusce",
  "gravida",
  "habitant",
  "habitasse",
  "hac",
  "hendrerit",
  "hymenaeos",
  "iaculis",
  "id",
  "imperdiet",
  "in",
  "inceptos",
  "integer",
  "interdum",
  "ipsum",
  "justo",
  "lacinia",
  "lacus",
  "laoreet",
  "lectus",
  "leo",
  "libero",
  "ligula",
  "litora",
  "lobortis",
  "lorem",
  "luctus",
  "maecenas",
  "magna",
  "magnis",
  "malesuada",
  "massa",
  "mattis",
  "mauris",
  "metus",
  "mi",
  "molestie",
  "mollis",
  "montes",
  "morbi",
  "mus",
  "nam",
  "nascetur",
  "natoque",
  "nec",
  "neque",
  "netus",
  "nibh",
  "nisi",
  "nisl",
  "non",
  "nonummy",
  "nostra",
  "nulla",
  "nullam",
  "nunc",
  "odio",
  "orci",
  "ornare",
  "parturient",
  "pede",
  "pellentesque",
  "penatibus",
  "per",
  "pharetra",
  "phasellus",
  "placerat",
  "platea",
  "porta",
  "porttitor",
  "posuere",
  "potenti",
  "praesent",
  "pretium",
  "primis",
  "proin",
  "pulvinar",
  "purus",
  "quam",
  "quis",
  "quisque",
  "rhoncus",
  "ridiculus",
  "risus",
  "rutrum",
  "sagittis",
  "sapien",
  "scelerisque",
  "sed",
  "sem",
  "semper",
  "senectus",
  "sit",
  "sociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssoincidusociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "vsociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "sociosqu",
  "ssociis",
  "s",
  "vulputate",
];

export function dbtLoremIpsum(arguments_: unknown[], seed: unknown): DbtLoremResult {
  const keywordObject = arguments_.at(-1);
  const positional =
    typeof keywordObject === "object" && keywordObject !== null && !Array.isArray(keywordObject) && Object.hasOwn(keywordObject, "__keywords")
      ? arguments_.slice(0, -1)
      : arguments_;
  const keywords = positional.length === arguments_.length ? {} : { ...(keywordObject as Record<string, unknown>) };
  delete keywords.__keywords;
  const unexpected = Object.keys(keywords).find((key) => !["n", "min", "max", "html"].includes(key));
  if (unexpected) throw new DbtError(`lipsum() received an unexpected keyword argument ${JSON.stringify(unexpected)}`, { code: "INVALID_JINJA_ARGUMENT" });
  if (positional.length > 1) throw new DbtError("lipsum() accepts one positional paragraph count", { code: "INVALID_JINJA_ARGUMENT" });
  if (positional.length > 0 && Object.hasOwn(keywords, "n"))
    throw new DbtError("lipsum() received the paragraph count more than once", { code: "INVALID_JINJA_ARGUMENT" });

  const paragraphValue = positional[0] ?? keywords.n ?? 5;
  const minimum = integer(keywords.min ?? 20, "lipsum minimum word count");
  const maximum = integer(keywords.max ?? 100, "lipsum maximum word count");
  const paragraphs = integer(paragraphValue, "lipsum paragraph count");
  const html = keywords.html === undefined ? false : keywords.html;
  if (typeof html !== "boolean") throw new DbtError("lipsum html option must be a boolean", { code: "INVALID_JINJA_ARGUMENT" });
  if (minimum < 0n || maximum > BigInt(Number.MAX_SAFE_INTEGER) || paragraphs < 0n || paragraphs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DbtError("lipsum counts must be non-negative integers", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const random = createRandom(seed);
  const output: string[] = [];
  for (let paragraph = 0; paragraph < Number(paragraphs); paragraph += 1) {
    let nextCapitalized = true;
    let lastFullStop = 0;
    let lastWord = "";
    const wordCount = Number(random(minimum, maximum));
    const words: string[] = [];
    for (let index = 0; index < wordCount; index += 1) {
      let word = "";
      do {
        word = LIPSUM_WORDS[Number(random(0n, BigInt(LIPSUM_WORDS.length)))] ?? "";
      } while (word === lastWord);
      lastWord = word;
      if (nextCapitalized) {
        word = word.slice(0, 1).toUpperCase() + word.slice(1);
        nextCapitalized = false;
      }
      words.push(word);
      if (index - lastFullStop > Number(random(10n, 20n))) {
        words[words.length - 1] += ".";
        lastFullStop = index;
        nextCapitalized = true;
      }
    }
    if (words.length === 0) words.push(".");
    else if (!words.at(-1)!.endsWith(".")) words[words.length - 1] += ".";
    const text = words.join(" ");
    output.push(html ? `<p>${text}</p>` : text);
  }
  return { text: output.length > 0 ? `${output.join("\n\n")}\n\n` : "", html };
}
