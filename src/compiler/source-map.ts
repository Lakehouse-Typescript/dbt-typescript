import { randomUUID } from "node:crypto";

export interface TemplateSourceSegment {
  start: number;
  end: number;
  filePath: string;
  sourceStart: number;
  sourceText: string;
}

export interface TemplateSourceLocation {
  filePath: string;
  start: number;
  end: number;
}

export interface TemplateSourceTracking {
  markers: Map<string, TemplateSourceLocation>;
  sources: Map<string, string>;
  markerPrefix: string;
  nextMarker: number;
}

export interface RenderedTemplateSourceSpan {
  outputStart: number;
  outputEnd: number;
  filePath: string;
  sourceStart: number;
  sourceEnd: number;
}

export interface StrippedTemplateSource {
  sql: string;
  spans: RenderedTemplateSourceSpan[];
}

export function createTemplateSourceTracking(): TemplateSourceTracking {
  return { markers: new Map(), sources: new Map(), markerPrefix: randomUUID().replaceAll("-", ""), nextMarker: 0 };
}

function templateTagEnd(source: string, start: number, opener: "{{" | "{%" | "{#"): number {
  const closer = opener === "{{" ? "}}" : opener === "{%" ? "%}" : "#}";
  let quote = "";
  let escaped = false;
  for (let index = start + 2; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (opener === "{#") {
      if (source.startsWith(closer, index)) return index + 2;
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (source.startsWith(closer, index)) return index + 2;
  }
  return source.length;
}

interface TemplateOutputRange {
  start: number;
  end: number;
  kind: "text" | "expression";
}

function templateOutputRanges(source: string): TemplateOutputRange[] {
  const ranges: TemplateOutputRange[] = [];
  let cursor = 0;
  let index = 0;
  while (index < source.length) {
    const opener = source.startsWith("{{", index) ? "{{"
      : source.startsWith("{%", index) ? "{%"
        : source.startsWith("{#", index) ? "{#"
          : undefined;
    if (!opener) {
      index += 1;
      continue;
    }
    if (index > cursor) ranges.push({ start: cursor, end: index, kind: "text" });
    const tagEnd = templateTagEnd(source, index, opener);
    if (opener === "{{") ranges.push({ start: index, end: tagEnd, kind: "expression" });
    if (opener === "{%" && /^\{%[-+]?\s*raw\s*[-+]?%\}/.test(source.slice(index, tagEnd))) {
      const rawContentStart = tagEnd;
      const endRaw = /\{%[-+]?\s*endraw\s*[-+]?%\}/g;
      endRaw.lastIndex = rawContentStart;
      const closing = endRaw.exec(source);
      if (closing) {
        if (closing.index > rawContentStart) ranges.push({ start: rawContentStart, end: closing.index, kind: "text" });
        cursor = closing.index + closing[0].length;
        index = cursor;
        continue;
      }
    }
    cursor = tagEnd;
    index = tagEnd;
  }
  if (cursor < source.length) ranges.push({ start: cursor, end: source.length, kind: "text" });
  return ranges;
}

function marker(id: string, side: "S" | "E", tracking: TemplateSourceTracking): string {
  return `/*__DBT_SOURCE_${tracking.markerPrefix}_${id}_${side}__*/`;
}

export function instrumentTemplateSource(
  source: string,
  segments: readonly TemplateSourceSegment[],
  tracking: TemplateSourceTracking
): string {
  const ranges = templateOutputRanges(source);
  const insertions: Array<{ offset: number; text: string }> = [];
  for (const range of ranges) {
    for (const segment of segments) {
      const overlapStart = Math.max(range.start, segment.start);
      const overlapEnd = Math.min(range.end, segment.end);
      if (overlapStart >= overlapEnd) continue;
      let start = overlapStart;
      let end = overlapEnd;
      if (range.kind === "text") {
        while (start < end && /\s/.test(source[start] ?? "")) start += 1;
        while (end > start && /\s/.test(source[end - 1] ?? "")) end -= 1;
      }
      if (start >= end) continue;
      const id = String(tracking.nextMarker++);
      const markerId = `${tracking.markerPrefix}_${id}`;
      tracking.markers.set(markerId, {
        filePath: segment.filePath,
        start: segment.sourceStart + start - segment.start,
        end: segment.sourceStart + end - segment.start
      });
      tracking.sources.set(segment.filePath, segment.sourceText);
      insertions.push({ offset: start, text: marker(id, "S", tracking) }, { offset: end, text: marker(id, "E", tracking) });
    }
  }
  if (insertions.length === 0) return source;
  insertions.sort((left, right) => right.offset - left.offset);
  let output = source;
  for (const insertion of insertions) {
    output = output.slice(0, insertion.offset) + insertion.text + output.slice(insertion.offset);
  }
  return output;
}

export function stripTemplateSourceMarkers(source: string, tracking: TemplateSourceTracking): StrippedTemplateSource {
  const markerPattern = new RegExp(`\\/\\*__DBT_SOURCE_${tracking.markerPrefix}_(\\d+)_(S|E)__\\*\\/`, "g");
  const openMarkers = new Map<string, number[]>();
  const spans: RenderedTemplateSourceSpan[] = [];
  let output = "";
  let sourceCursor = 0;
  for (const match of source.matchAll(markerPattern)) {
    const index = match.index ?? 0;
    output += source.slice(sourceCursor, index);
    const id = `${tracking.markerPrefix}_${match[1] ?? ""}`;
    if (match[2] === "S") {
      const starts = openMarkers.get(id) ?? [];
      starts.push(output.length);
      openMarkers.set(id, starts);
    } else {
      const starts = openMarkers.get(id);
      const outputStart = starts?.pop();
      const location = tracking.markers.get(id);
      if (outputStart !== undefined && location) {
        spans.push({
          outputStart,
          outputEnd: output.length,
          filePath: location.filePath,
          sourceStart: location.start,
          sourceEnd: location.end
        });
      }
      if (!starts || starts.length === 0) openMarkers.delete(id);
    }
    sourceCursor = index + match[0].length;
  }
  output += source.slice(sourceCursor);
  const trimmed = output.trim();
  const leadingTrim = output.length - output.trimStart().length;
  return {
    sql: trimmed,
    spans: spans.map((span) => ({
      ...span,
      outputStart: Math.max(0, span.outputStart - leadingTrim),
      outputEnd: Math.min(trimmed.length, span.outputEnd - leadingTrim)
    })).filter((span) => span.outputStart < span.outputEnd)
  };
}
