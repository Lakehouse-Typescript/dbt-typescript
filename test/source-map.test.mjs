import assert from "node:assert/strict";
import test from "node:test";
import { createTemplateSourceTracking, instrumentTemplateSource, stripTemplateSourceMarkers } from "../dist/compiler/source-map.js";

test("maps template output to its original files across expressions, comments, and raw blocks", () => {
  const source = `  select {{ "}}" }} {# ignored #} {% raw %}{{ literal }}{% endraw %}  `;
  const split = source.indexOf("{% raw");
  const tracking = createTemplateSourceTracking();
  const instrumented = instrumentTemplateSource(
    source,
    [
      { start: 0, end: split, filePath: "model.sql", sourceStart: 10, sourceText: "model source" },
      { start: split, end: source.length, filePath: "macro.sql", sourceStart: 20, sourceText: "macro source" },
      { start: source.length, end: source.length + 5, filePath: "unused.sql", sourceStart: 0, sourceText: "unused" },
    ],
    tracking,
  );
  const stripped = stripTemplateSourceMarkers(instrumented, tracking);
  assert.equal(stripped.sql, source.trim());
  assert.deepEqual(
    stripped.spans.map((span) => [stripped.sql.slice(span.outputStart, span.outputEnd), span.filePath, span.sourceStart]),
    [
      ["select", "model.sql", 12],
      ['{{ "}}" }}', "model.sql", 19],
      ["{{ literal }}", "macro.sql", 20 + source.indexOf("{{ literal }}") - split],
    ],
  );
  assert.equal(tracking.sources.has("unused.sql"), false);
  assert.equal(instrumentTemplateSource("  ", [{ start: 0, end: 2, filePath: "empty.sql", sourceStart: 0, sourceText: "  " }], tracking), "  ");
});

test("handles repeated and incomplete markers while retaining their source offsets", () => {
  const tracking = createTemplateSourceTracking();
  const instrumented = instrumentTemplateSource("value", [{ start: 0, end: 5, filePath: "model.sql", sourceStart: 3, sourceText: "   value" }], tracking);
  const markers = instrumented.match(/\/\*__DBT_SOURCE_.*?__\*\//g);
  assert.equal(markers.length, 2);
  const [start, end] = markers;
  const unknownEnd = `/*__DBT_SOURCE_${tracking.markerPrefix}_999_E__*/`;
  const result = stripTemplateSourceMarkers(`  ${start}one${start}two${end}three${end}${unknownEnd}  `, tracking);
  assert.equal(result.sql, "onetwothree");
  assert.deepEqual(
    result.spans.map(({ outputStart, outputEnd, sourceStart, sourceEnd }) => [outputStart, outputEnd, sourceStart, sourceEnd]),
    [
      [3, 6, 3, 8],
      [0, 11, 3, 8],
    ],
  );
  assert.deepEqual(stripTemplateSourceMarkers(`${start}unfinished`, tracking), { sql: "unfinished", spans: [] });
});

test("maps escaped template quotes without treating embedded delimiters as tag endings", () => {
  const source = String.raw`select {{ "quoted \" }} stays" }} as value {# ignored }} #} {% raw %}{{ literal }}{% endraw %} end`;
  const tracking = createTemplateSourceTracking();
  const instrumented = instrumentTemplateSource(
    source,
    [{ start: 0, end: source.length, filePath: "model.sql", sourceStart: 0, sourceText: source }],
    tracking,
  );
  const result = stripTemplateSourceMarkers(instrumented, tracking);
  assert.equal(result.sql, source);
  assert.deepEqual(
    result.spans.map((span) => result.sql.slice(span.outputStart, span.outputEnd)),
    ["select", String.raw`{{ "quoted \" }} stays" }}`, "as value", "{{ literal }}", "end"],
  );
  assert.ok(result.spans.every((span) => source.slice(span.sourceStart, span.sourceEnd) === result.sql.slice(span.outputStart, span.outputEnd)));
});
