import assert from "node:assert/strict";
import test from "node:test";
import { lookupPythonUnicodeName } from "../dist/core/python-unicode-names.js";
import {
  parsePythonLiteral,
  pythonBooleanValue,
  pythonNumberValue,
  PythonBytes,
  PythonComplex,
  PythonDictionary,
  PythonEllipsis,
  PYTHON_ELLIPSIS,
  PythonSet,
  PythonTuple,
} from "../dist/core/python-literal.js";

test("resolves Unicode character names and algorithmic syllables", () => {
  for (const [name, value] of [
    ["snowman", "☃"],
    ["HANGUL SYLLABLE GA", "가"],
    ["HANGUL SYLLABLE A", "아"],
    ["HANGUL SYLLABLE EUM", "음"],
    ["HANGUL SYLLABLE HIH", "힣"],
    ["CJK UNIFIED IDEOGRAPH-4E00", "一"],
    ["CJK UNIFIED IDEOGRAPH-20000", String.fromCodePoint(0x20000)],
    ["CJK COMPATIBILITY IDEOGRAPH-F900", "豈"],
    ["NUSHU CHARACTER-1B170", String.fromCodePoint(0x1b170)],
  ]) {
    assert.equal(lookupPythonUnicodeName(name), value, name);
    assert.equal(parsePythonLiteral(`'\\N{${name}}'`).value, value, name);
  }
  for (const name of [
    "HANGUL SYLLABLE ",
    "HANGUL SYLLABLE XYZ",
    "HANGUL SYLLABLE GAX",
    "CJK UNIFIED IDEOGRAPH-ZZZZ",
    "CJK UNIFIED IDEOGRAPH-110000",
    "CJK UNIFIED IDEOGRAPH-FFFF",
    "NO SUCH NAME",
  ]) {
    assert.equal(lookupPythonUnicodeName(name), undefined, name);
  }
});

test("parses Python primitives, numeric forms, and complex values", () => {
  assert.deepEqual(parsePythonLiteral("True"), { parsed: true, value: true });
  assert.deepEqual(parsePythonLiteral("False"), { parsed: true, value: false });
  assert.deepEqual(parsePythonLiteral("None"), { parsed: true, value: null });
  assert.equal(parsePythonLiteral("...").value, PYTHON_ELLIPSIS);
  assert.equal(parsePythonLiteral("1_000").value, 1000);
  assert.equal(parsePythonLiteral("0xff").value, 255);
  assert.equal(parsePythonLiteral("0o17").value, 15);
  assert.equal(parsePythonLiteral("0b101").value, 5);
  assert.equal(parsePythonLiteral("-9007199254740992").value, -9007199254740992n);
  assert.equal(parsePythonLiteral(".5e2").value, 50);
  assert.deepEqual(parsePythonLiteral("1.5 - 2j").value, new PythonComplex(1.5, -2));
  assert.deepEqual(parsePythonLiteral("3j").value, new PythonComplex(0, 3));
  assert.deepEqual(parsePythonLiteral("-2J").value, new PythonComplex(0, -2));
  assert.deepEqual(parsePythonLiteral("2 + 3j").value, new PythonComplex(2, 3));
  assert.equal(parsePythonLiteral("5 + 2").parsed, false);
});

test("parses escaped, raw, byte, triple-quoted, and adjacent strings", () => {
  assert.equal(parsePythonLiteral("'a\\n\\t\\\\\\'\\x41\\u263a\\U0001F600\\101'").value, "a\n\t\\'A☺😀A");
  assert.equal(parsePythonLiteral("r'raw\\n'").value, "raw\\n");
  assert.equal(parsePythonLiteral("'line\\" + "\n" + "continued'").value, "linecontinued");
  assert.equal(parsePythonLiteral("'line\\" + "\r\n" + "continued'").value, "linecontinued");
  assert.equal(parsePythonLiteral("'\\N{SNOWMAN}'").value, "☃");
  assert.equal(parsePythonLiteral("'''line one\nline two'''").value, "line one\nline two");
  assert.equal(parsePythonLiteral("'left'  \"right\"").value, "leftright");
  assert.equal(parsePythonLiteral("b'\\t\\x41\\''").value.toString(), "b'\\tA\\''");
  assert.equal(parsePythonLiteral("br'\\n'").value.toString(), "b'\\\\n'");
  assert.equal(parsePythonLiteral("b'\\u0041\\N{SNOWMAN}'").value.toString(), "b'\\\\u0041\\\\N{SNOWMAN}'");
  assert.equal(parsePythonLiteral("u'hello'").value, "hello");
  assert.equal(parsePythonLiteral("'a' b'b'").parsed, false);
  assert.equal(parsePythonLiteral("'é'").parsed, true);
  assert.equal(parsePythonLiteral("b'é'").parsed, false);
});

test("parses sequences, mappings, sets, and hash-equivalent Python keys", () => {
  assert.deepEqual(parsePythonLiteral("[]").value, []);
  assert.deepEqual(parsePythonLiteral("[1, 2, [3]]").value, [1, 2, [3]]);
  assert.deepEqual(parsePythonLiteral("()").value, new PythonTuple());
  assert.equal(parsePythonLiteral("(1)").value, 1);
  assert.deepEqual(parsePythonLiteral("(1,)").value, new PythonTuple([1]));
  assert.deepEqual(parsePythonLiteral("(1, 2)").value, new PythonTuple([1, 2]));
  assert.deepEqual(parsePythonLiteral("{}").value, {});
  assert.deepEqual(parsePythonLiteral("{'a': 1, 'b': [2]}").value, Object.assign(Object.create(null), { a: 1, b: [2] }));
  assert.deepEqual([...parsePythonLiteral("{1, True, 1.0, None, ...}").value], [1, null, PYTHON_ELLIPSIS]);
  const mapping = parsePythonLiteral("{1: 'first', True: 'updated', (2, 3): 'tuple'}").value;
  assert.ok(mapping instanceof PythonDictionary);
  assert.equal(mapping.get(1), "updated");
  assert.equal(mapping.get(new PythonTuple([2, 3])), "tuple");
  assert.deepEqual([...mapping.keys()], [1, new PythonTuple([2, 3])]);
  assert.equal(mapping.has(true), true);
  assert.deepEqual([...parsePythonLiteral("set()").value], []);
  assert.equal(parsePythonLiteral("{'a', 'b'}").value instanceof PythonSet, true);
});

test("renders Python wrapper values and supports mutable Python collection APIs", () => {
  const tuple = new PythonTuple(["text", true, null, PYTHON_ELLIPSIS]);
  assert.equal(tuple.toString(), "('text', True, None, Ellipsis)");
  assert.equal(Object.isFrozen(tuple), true);
  assert.throws(() => tuple.push(1), TypeError);
  const nestedTuple = new PythonTuple([[1, "two"], new Set([false]), new Map([["key", 3]]), { field: null }]);
  assert.equal(nestedTuple.toString(), "([1, 'two'], {False}, {'key': 3}, {'field': None})");

  const bytes = new PythonBytes([9, 10, 13, 92, 39, 0, 31, 32, 65, 126, 127, 255, 321]);
  assert.equal(bytes.toString(), "b'\\t\\n\\r\\\\\\'\\x00\\x1f A~\\x7f\\xffA'");
  assert.equal(new PythonComplex(0, -2).toString(), "-2j");
  assert.equal(new PythonComplex(2, -3).toString(), "(2-3j)");
  assert.equal(new PythonComplex(2, 3).toString(), "(2+3j)");
  assert.equal(new PythonEllipsis().toString(), "Ellipsis");

  const values = new PythonSet([1, true, 1n, new PythonComplex(1, 0), "1", new PythonBytes([65]), PYTHON_ELLIPSIS]);
  assert.equal(values.size, 4);
  assert.equal(values.has(true), true);
  assert.equal(values.delete(1n), true);
  assert.equal(values.has(1), false);
  values.clear();
  assert.equal(values.size, 0);
  assert.throws(() => values.add([]), /hashable/);

  const dictionary = new PythonDictionary([
    [1, "first"],
    [true, "updated"],
    [new PythonTuple(["key"]), 3],
  ]);
  assert.equal(dictionary.size, 2);
  assert.equal(dictionary.get(1n), "updated");
  assert.deepEqual(
    [...dictionary],
    [
      [1, "updated"],
      [new PythonTuple(["key"]), 3],
    ],
  );
  assert.deepEqual(
    [...dictionary.entries()],
    [
      [1, "updated"],
      [new PythonTuple(["key"]), 3],
    ],
  );
  const visited = [];
  dictionary.forEach((value, key, self) => {
    visited.push([key, value, self === dictionary]);
  });
  assert.equal(visited.length, 2);
  assert.deepEqual([...dictionary.values()], ["updated", 3]);
  assert.equal(dictionary.delete(1), true);
  assert.equal(dictionary.delete("missing"), false);
  dictionary.clear();
  assert.equal(dictionary.size, 0);
  assert.throws(() => dictionary.set({ key: 1 }, "value"), /hashable/);
  assert.throws(() => dictionary.get(new PythonComplex(1, Number.POSITIVE_INFINITY)), /finite/);
});

test("coerces finite numbers and booleans and rejects malformed literal forms", () => {
  assert.equal(pythonBooleanValue(true), true);
  assert.equal(pythonBooleanValue(" False "), false);
  assert.equal(pythonBooleanValue("unknown"), undefined);
  assert.equal(pythonBooleanValue(1), undefined);
  assert.equal(pythonNumberValue(1.5), 1.5);
  assert.equal(pythonNumberValue(Infinity), undefined);
  assert.equal(pythonNumberValue(10n), 10n);
  assert.equal(pythonNumberValue("0x10"), 16);
  assert.equal(pythonNumberValue("3 + 2j"), undefined);
  const invalid = [
    "maybe",
    "0x",
    "1__0",
    "1abc",
    "1e999",
    "0x1j",
    "1 + nope",
    "'unfinished",
    "'line\nbreak'",
    "'" + "\\",
    "'\\x1'",
    "'\\U00110000'",
    "'\\N{UNKNOWN NAME}'",
    "fr'not a supported prefix'",
    "[1 2]",
    "(1 2)",
    "{'key' 1}",
    "{1, 2",
  ];
  for (const source of invalid) assert.equal(parsePythonLiteral(source).parsed, false, source);
  assert.equal(parsePythonLiteral("'\\uD800'").parsed, true);
});

test("parses trailing commas and rejects unfinished collection literals", () => {
  assert.deepEqual(parsePythonLiteral("{'id': 1,}").value, Object.assign(Object.create(null), { id: 1 }));
  const set = parsePythonLiteral("{1, 2,}").value;
  assert.ok(set instanceof PythonSet);
  assert.deepEqual([...set], [1, 2]);
  for (const source of ["[1,", "(1,", "{'id': 1,", "{1,", "{'id': 1, 'other'}", "{1, 2: 3}"]) {
    assert.equal(parsePythonLiteral(source).parsed, false, source);
  }
});

test("rejects malformed Unicode escapes, complex numbers, and mapping separators", () => {
  for (const source of ["'\\N'", "'\\N{SNOWMAN'", "1e999j", `${"9".repeat(400)} + 1j`, "{'a': 1 'b': 2}", "{'a': 1, 'b'}"]) {
    assert.equal(parsePythonLiteral(source).parsed, false, source);
  }
});

test("formats singleton tuples and handles missing or fractional set keys", () => {
  assert.equal(new PythonTuple(["only"]).toString(), "('only',)");
  assert.equal(new PythonTuple([new Set(), new PythonBytes([65]), new PythonComplex(2, 3)]).toString(), "(set(), b'A', (2+3j))");
  const values = new PythonSet([1.25, new PythonComplex(1.25, 0)]);
  assert.equal(values.size, 1);
  assert.equal(values.has(1.25), true);
  assert.equal(values.delete("missing"), false);
  assert.equal(values.delete(new PythonComplex(1.25, 0)), true);
});
