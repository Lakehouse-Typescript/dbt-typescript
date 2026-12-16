const STATIC_MACROS = new Set(["config", "ref", "source"]);

class LiteralCallParser {
  private index = 0;

  constructor(private readonly source: string) {}

  parse(): boolean {
    this.skipWhitespace();
    const name = this.readIdentifier();
    if (!name || !STATIC_MACROS.has(name)) return false;
    this.skipWhitespace();
    if (!this.consume("(")) return false;
    this.skipWhitespace();
    if (this.consume(")")) return this.atEnd();

    let sawKeyword = false;
    while (!this.atEnd()) {
      this.skipWhitespace();
      const start = this.index;
      const keyword = this.readIdentifier();
      let isKeyword = false;
      if (keyword) {
        this.skipWhitespace();
        if (this.source[this.index] === "=" && this.source[this.index + 1] !== "=") {
          this.index += 1;
          sawKeyword = true;
          isKeyword = true;
        } else {
          this.index = start;
        }
      }
      if (!isKeyword && sawKeyword) return false;
      if (!this.readLiteral()) return false;
      this.skipWhitespace();
      if (this.consume(")")) return this.atEnd();
      if (!this.consume(",")) return false;
      this.skipWhitespace();
      if (this.consume(")")) return this.atEnd();
      if (this.atEnd()) return false;
    }
    return false;
  }

  private readLiteral(): boolean {
    this.skipWhitespace();
    const character = this.source[this.index];
    if (character === "'" || character === '"') return this.readString(character);
    if (character === "[") return this.readSequence();
    if (character === "{") return this.readMapping();

    const rest = this.source.slice(this.index);
    const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)?.[0];
    if (number) {
      this.index += number.length;
      return true;
    }
    const literal = /^(?:true|false|none|True|False|None|null)\b/.exec(rest)?.[0];
    if (literal) {
      this.index += literal.length;
      return true;
    }
    return false;
  }

  private readString(quote: string): boolean {
    this.index += 1;
    while (this.index < this.source.length) {
      const character = this.source[this.index]!;
      if (character === "\\") {
        this.index += 1;
        if (this.index >= this.source.length || this.source[this.index] === "\n" || this.source[this.index] === "\r") return false;
        this.index += 1;
        continue;
      }
      if (character === quote) {
        this.index += 1;
        return true;
      }
      if (character === "\n" || character === "\r") return false;
      this.index += 1;
    }
    return false;
  }

  private readSequence(): boolean {
    this.index += 1;
    this.skipWhitespace();
    if (this.consume("]")) return true;
    while (!this.atEnd()) {
      if (!this.readLiteral()) return false;
      this.skipWhitespace();
      if (this.consume("]")) return true;
      if (!this.consume(",")) return false;
      this.skipWhitespace();
      if (this.consume("]")) return true;
    }
    return false;
  }

  private readMapping(): boolean {
    this.index += 1;
    this.skipWhitespace();
    if (this.consume("}")) return true;
    while (!this.atEnd()) {
      if (!this.readLiteral()) return false;
      this.skipWhitespace();
      if (!this.consume(":")) return false;
      if (!this.readLiteral()) return false;
      this.skipWhitespace();
      if (this.consume("}")) return true;
      if (!this.consume(",")) return false;
      this.skipWhitespace();
      if (this.consume("}")) return true;
    }
    return false;
  }

  private readIdentifier(): string | undefined {
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.source.slice(this.index))?.[0];
    if (!identifier) return undefined;
    this.index += identifier.length;
    return identifier;
  }

  private skipWhitespace(): void {
    while (/\s/.test(this.source[this.index] ?? "")) this.index += 1;
  }

  private consume(value: string): boolean {
    if (!this.source.startsWith(value, this.index)) return false;
    this.index += value.length;
    return true;
  }

  private atEnd(): boolean {
    this.skipWhitespace();
    return this.index === this.source.length;
  }
}

function findExpressionEnd(source: string, start: number): number {
  const stack: string[] = [];
  let quote: string | undefined;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote) {
      if (character === "\\") {
        index += 1;
        continue;
      }
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "(" || character === "[" || character === "{") {
      stack.push(character === "(" ? ")" : character === "[" ? "]" : "}");
      continue;
    }
    if (character === ")" || character === "]" || character === "}") {
      if (stack.length > 0) {
        if (stack.pop() !== character) return -1;
        continue;
      }
      if (character === "}" && source[index + 1] === "}") return index;
      return -1;
    }
  }
  return -1;
}

function expressionBody(source: string, start: number, end: number): string {
  let body = source.slice(start, end).trim();
  if (body.startsWith("-") || body.startsWith("+")) body = body.slice(1).trimStart();
  if (body.endsWith("-") || body.endsWith("+")) body = body.slice(0, -1).trimEnd();
  return body;
}

/** Returns only the eligible Jinja calls, or undefined when full rendering is needed. */
export function extractStaticModelTemplate(source: string): string | undefined {
  const calls: string[] = [];
  let index = 0;
  while (index < source.length) {
    const opener = source.indexOf("{", index);
    if (opener < 0) break;
    const kind = source[opener + 1];
    if (kind === "#") {
      const end = source.indexOf("#}", opener + 2);
      if (end < 0) return undefined;
      index = end + 2;
      continue;
    }
    if (kind === "%") return undefined;
    if (kind !== "{") {
      index = opener + 1;
      continue;
    }
    const end = findExpressionEnd(source, opener + 2);
    if (end < 0) return undefined;
    if (!new LiteralCallParser(expressionBody(source, opener + 2, end)).parse()) return undefined;
    calls.push(source.slice(opener, end + 2));
    index = end + 2;
  }
  return calls.join("\n");
}
