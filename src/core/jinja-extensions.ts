import nunjucks from "nunjucks";
import { isDeepStrictEqual } from "node:util";
import { jinjaPythonLookup, jinjaPythonModulo, jinjaPythonText, jinjaTuple } from "./jinja-python.js";

type LoopControl = "break" | "continue";

interface NunjucksCompilerInstance {
  compile(node: unknown, frame: unknown): void;
  _compileAggregate(node: unknown, frame: unknown, startChar?: string, endChar?: string): void;
  _compileExpression(node: unknown, frame: unknown): void;
  _emit(value: string): void;
  fail(message: string, lineno?: number, colno?: number): never;
  _emitLine(value: string): void;
  _tmpid(): string;
  buffer?: string | null;
  __dbtLoopControlDepth?: number;
  __dbtRecursiveLoopControlDepth?: number;
}

interface NunjucksCompilerModule {
  compiler?: {
    Compiler?: {
      prototype?: Record<string, unknown>;
    };
  };
  parser?: {
    Parser?: {
      prototype?: Record<string, unknown>;
    };
  };
  default?: NunjucksCompilerModule;
}

interface NunjucksCompileFrame {
  push(): NunjucksCompileFrame;
  set(name: string, value: string): void;
}

interface NunjucksParserInstance {
  peekToken(): { value: unknown; lineno?: number; colno?: number; type?: string } | null;
  nextToken(): { value: unknown; lineno?: number; colno?: number; type?: string } | null;
  skipSymbol(value: string): boolean;
  skip(type: string): boolean;
  parsePrimary(): unknown;
  parseUnary(noFilters?: boolean): unknown;
  parseCompare(): unknown;
  parseSignature(): unknown;
  parseOr(): unknown;
  parseExpression(): unknown;
  advanceAfterBlockEnd(name?: string): unknown;
  parseUntilBlocks(...blocks: string[]): nunjucks.nodes.NodeList;
  fail(message: string, lineno?: number, colno?: number): never;
}

interface DbtJinjaLoopEnvironment extends nunjucks.Environment {
  __dbtJinjaLookup: typeof jinjaPythonLookup;
  __dbtJinjaModulo: typeof jinjaPythonModulo;
  __dbtJinjaText: typeof jinjaPythonText;
  __dbtJinjaTuple: typeof jinjaTuple;
  __dbtJinjaLoopIterable(value: unknown, tupleEntry: boolean): unknown;
  __dbtJinjaFilterLoop(value: unknown, predicate: (item: unknown) => boolean, tupleEntry: boolean): unknown[];
  __dbtJinjaLoopItemAt(value: unknown, index: number, tupleEntry: boolean): unknown;
  __dbtJinjaLoopValuesEqual(left: unknown, right: unknown): boolean;
  __dbtJinjaLoopControl(action: LoopControl, output: string): RecursiveLoopControlSignal;
}

const recursiveLoopControlMarker = Symbol("recursive-loop-control");

interface RecursiveLoopControlSignal {
  readonly marker: typeof recursiveLoopControlMarker;
  readonly action: LoopControl;
  readonly output: string;
}

function isRecursiveLoopControlSignal(value: unknown): value is RecursiveLoopControlSignal {
  return typeof value === "object" && value !== null && (value as RecursiveLoopControlSignal).marker === recursiveLoopControlMarker;
}

function jinjaLoopIterable(value: unknown, tupleEntry: boolean): unknown {
  if (value instanceof Map) return tupleEntry ? [...value.entries()] : [...value.keys()];
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return [...value];
  if (value instanceof Set) return [...value];
  if (typeof value === "object" && value !== null) {
    const iterator = (value as { [Symbol.iterator]?: unknown })[Symbol.iterator];
    if (typeof iterator === "function") return [...(value as Iterable<unknown>)];
    return tupleEntry ? Object.entries(value) : Object.keys(value);
  }
  return value;
}

function jinjaFilterLoop(value: unknown, predicate: (item: unknown) => boolean, tupleEntry: boolean): unknown[] {
  const iterable = jinjaLoopIterable(value, tupleEntry);
  return Array.isArray(iterable) ? iterable.filter(predicate) : [];
}

function jinjaLoopItemAt(value: unknown, index: number, tupleEntry: boolean): unknown {
  if (index < 0) return undefined;
  if (typeof value === "string" || Array.isArray(value)) return value[index];
  if (value instanceof Map) {
    const entry = [...value.entries()][index];
    if (!entry) return undefined;
    return tupleEntry ? entry : entry[0];
  }
  if (typeof value === "object" && value !== null) {
    const key = Object.keys(value)[index];
    if (key === undefined) return undefined;
    return tupleEntry ? [key, (value as Record<string, unknown>)[key]] : key;
  }
  return undefined;
}

function jinjaLoopTargetValues(item: unknown, targetCount: number): unknown[] {
  if (targetCount === 1) return [item];
  return Array.from({ length: targetCount }, (_, index) => {
    if ((typeof item !== "object" || item === null) && typeof item !== "string") return undefined;
    return (item as Record<number, unknown>)[index];
  });
}

class RecursiveLoopExtension implements nunjucks.Extension {
  readonly tags: string[] = [];
  readonly autoescape = false;

  parse(parser: nunjucks.parser.Parser, _nodes: typeof nunjucks.nodes, _lexer: typeof nunjucks.lexer): nunjucks.NodeType {
    return parser.fail("The recursive loop helper is internal");
  }

  run(
    _context: unknown,
    value: unknown,
    renderItemValue: unknown,
    filterItemValue: unknown,
    renderElseValue: unknown,
    targetCountValue: unknown,
    tupleEntryValue: unknown,
  ): nunjucks.runtime.SafeString {
    if (typeof renderItemValue !== "function") throw new TypeError("Recursive loop body is not callable");

    const renderItem = renderItemValue as (...args: unknown[]) => unknown;
    const filterItem = typeof filterItemValue === "function" ? (filterItemValue as (...args: unknown[]) => unknown) : undefined;
    const renderElse = typeof renderElseValue === "function" ? (renderElseValue as (...args: unknown[]) => unknown) : undefined;
    const targetCount = typeof targetCountValue === "number" ? Math.max(1, Math.trunc(targetCountValue)) : 1;
    const tupleEntry = tupleEntryValue === true;

    const renderLevel = (iterableValue: unknown, depth0: number): string => {
      const iterable = jinjaLoopIterable(iterableValue, tupleEntry);
      const sourceItems = Array.isArray(iterable) ? iterable : [];
      const items = filterItem ? sourceItems.filter((item) => String(filterItem(...jinjaLoopTargetValues(item, targetCount))) === "1") : sourceItems;

      if (items.length === 0) return renderElse ? String(renderElse()) : "";

      let hasPreviousChangedValues = false;
      let previousChangedValues: unknown[] = [];
      let output = "";

      for (let index = 0; index < items.length; index += 1) {
        const loop = ((children: unknown) => new nunjucks.runtime.SafeString(renderLevel(children, depth0 + 1))) as ((
          children: unknown,
        ) => nunjucks.runtime.SafeString) &
          Record<string, unknown>;
        Object.defineProperty(loop, "length", { value: items.length, configurable: true });
        Object.assign(loop, {
          index: index + 1,
          index0: index,
          revindex: items.length - index,
          revindex0: items.length - index - 1,
          first: index === 0,
          last: index === items.length - 1,
          depth: depth0 + 1,
          depth0,
          previtem: index === 0 ? undefined : items[index - 1],
          nextitem: index === items.length - 1 ? undefined : items[index + 1],
          cycle: (...values: unknown[]) => {
            if (values.length === 0) throw new TypeError("no items for cycling given");
            return values[index % values.length];
          },
          changed: (...values: unknown[]) => {
            const changed = !hasPreviousChangedValues || !isDeepStrictEqual(previousChangedValues, values);
            if (changed) {
              hasPreviousChangedValues = true;
              previousChangedValues = values;
            }
            return changed;
          },
        });

        const renderedItem = renderItem(...jinjaLoopTargetValues(items[index], targetCount), loop);
        if (isRecursiveLoopControlSignal(renderedItem)) {
          output += renderedItem.output;
          if (renderedItem.action === "break") break;
          continue;
        }
        output += String(renderedItem);
      }

      return output;
    };

    return new nunjucks.runtime.SafeString(renderLevel(value, 0));
  }

  truthy(_context: unknown, value: unknown): string {
    return value ? "1" : "";
  }
}

function installJinjaCompilerCompatibility(): void {
  const importedModule = nunjucks as unknown as NunjucksCompilerModule;
  const compilerPrototype = (importedModule.default ?? importedModule).compiler?.Compiler?.prototype;
  if (!compilerPrototype || compilerPrototype.__dbtJinjaCompilerCompatInstalled === true) return;

  const originalCompileCallExtension = compilerPrototype.compileCallExtension;
  if (typeof originalCompileCallExtension !== "function") return;

  const originalGroup = compilerPrototype.compileGroup;
  compilerPrototype.compileGroup = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown): void {
    const children = (node as { children: unknown[] }).children;
    if (children.length <= 1 && typeof originalGroup === "function") {
      originalGroup.call(this, node, frame);
      return;
    }
    this._emit("(env.__dbtJinjaTuple || function(x){return x;})(");
    this._compileAggregate(node, frame, "[", "]");
    this._emit(")");
  };
  compilerPrototype.compileLookupVal = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown): void {
    const lookup = node as { target: unknown; val: unknown };
    this._emit("(env.__dbtJinjaLookup || runtime.memberLookup)((");
    this._compileExpression(lookup.target, frame);
    this._emit("),");
    this._compileExpression(lookup.val, frame);
    this._emit(")");
  };
  compilerPrototype.compileMod = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown): void {
    const operation = node as { left: unknown; right: unknown };
    this._emit("(env.__dbtJinjaModulo || function(a,b){return a % b;})((");
    this.compile(operation.left, frame);
    this._emit("),(");
    this.compile(operation.right, frame);
    this._emit("))");
  };
  // Keep numbers numeric until they reach a text boundary.
  const floatLiterals = new WeakSet<object>();
  const floatOutput = (node: unknown): boolean => {
    const expression = node as { typename: string; target?: unknown };
    return (
      floatLiterals.has(expression) ||
      expression.typename === "Div" ||
      ((expression.typename === "Neg" || expression.typename === "Pos") && floatOutput(expression.target))
    );
  };
  compilerPrototype.compileConcat = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown): void {
    const { left, right } = node as { left: unknown; right: unknown };
    this._emit("(");
    for (const [index, operand] of [left, right].entries()) {
      this._emit("String((env.__dbtJinjaText || function(x){return x;})(");
      this.compile(operand, frame);
      this._emit(`, ${floatOutput(operand)}))`);
      if (index === 0) this._emit(" + ");
    }
    this._emit(")");
  };
  const originalOutput = compilerPrototype.compileOutput;
  if (typeof originalOutput === "function") {
    compilerPrototype.compileOutput = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown): void {
      const children = new Set((node as { children: unknown[] }).children);
      const compile = this.compile;
      this.compile = function (this: NunjucksCompilerInstance, child: unknown, childFrame: unknown): void {
        if (!children.has(child) || child instanceof nunjucks.nodes.TemplateData) {
          compile.call(this, child, childFrame);
          return;
        }
        this._emit("(env.__dbtJinjaText || function(x){return x;})(");
        compile.call(this, child, childFrame);
        this._emit(`, ${floatOutput(child)})`);
      };
      try {
        originalOutput.call(this, node, frame);
      } finally {
        this.compile = compile;
      }
    };
  }

  for (const [methodName, names] of [
    ["compileFunCall", new Set(["randrange", "lipsum"])],
    ["compileFilter", new Set(["random"])],
  ] as const) {
    const originalCompileCall = compilerPrototype[methodName];
    if (typeof originalCompileCall !== "function") continue;
    compilerPrototype[methodName] = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown, ...rest: unknown[]): unknown {
      const callNode = node as { name?: { value?: unknown }; args?: unknown };
      if (typeof callNode.name?.value !== "string" || !names.has(callNode.name.value) || !callNode.args) {
        return (originalCompileCall as (...args: unknown[]) => unknown).call(this, node, frame, ...rest);
      }
      const originalCompileAggregate = this._compileAggregate;
      this._compileAggregate = function (
        this: NunjucksCompilerInstance,
        aggregate: unknown,
        aggregateFrame: unknown,
        startChar?: string,
        endChar?: string,
      ): void {
        if (aggregate !== callNode.args) {
          originalCompileAggregate.call(this, aggregate, aggregateFrame, startChar, endChar);
          return;
        }
        originalCompileAggregate.call(this, aggregate, aggregateFrame, startChar, undefined);
        const children = (aggregate as { children?: unknown[] }).children ?? [];
        if (children.length > 0) this._emit(",");
        this._emit(`{ "__dbtRandomSeed": runtime.contextOrFrameLookup(context, frame, "RAND_SEED") }`);
        if (endChar) this._emit(endChar);
      };
      try {
        return (originalCompileCall as (...args: unknown[]) => unknown).call(this, node, frame, ...rest);
      } finally {
        this._compileAggregate = originalCompileAggregate;
      }
    };
  }

  const parserPrototype = (importedModule.default ?? importedModule).parser?.Parser?.prototype;
  if (parserPrototype && typeof parserPrototype.parseIs === "function") {
    const argumentTests = new Set(["divisibleby", "equalto", "eq", "ne", "gt", "ge", "lt", "le", "greaterthan", "lessthan", "sameas", "in", "filter", "test"]);
    const expressionEnd = new Set(["and", "or", "if", "else", "is", "in", "not", "recursive"]);
    const argumentTokens = new Set<string>([
      nunjucks.lexer.TOKEN_SYMBOL,
      nunjucks.lexer.TOKEN_STRING,
      nunjucks.lexer.TOKEN_INT,
      nunjucks.lexer.TOKEN_FLOAT,
      nunjucks.lexer.TOKEN_BOOLEAN,
      nunjucks.lexer.TOKEN_NONE,
      nunjucks.lexer.TOKEN_LEFT_BRACKET,
      nunjucks.lexer.TOKEN_LEFT_CURLY,
    ]);
    parserPrototype.parseIs = function (this: NunjucksParserInstance): unknown {
      const left = this.parseCompare() as nunjucks.NodeType & { lineno?: number; colno?: number };
      if (!this.skipSymbol("is")) return left;
      const negate = this.skipSymbol("not");
      const token = this.nextToken();
      if (!token || typeof token.value !== "string") return this.fail("Expected a test name after 'is'");
      const name = new nunjucks.nodes.Symbol(token.lineno, token.colno, token.value);
      let right: nunjucks.NodeType = name;
      const next = this.peekToken();
      if (next?.type === nunjucks.lexer.TOKEN_LEFT_PAREN) {
        right = new nunjucks.nodes.FunCall(token.lineno, token.colno, name, this.parseSignature() as nunjucks.nodes.NodeList);
      } else if (
        argumentTests.has(token.value) &&
        next &&
        !(typeof next.value === "string" && expressionEnd.has(next.value)) &&
        (argumentTokens.has(next.type ?? "") || (next.type === nunjucks.lexer.TOKEN_OPERATOR && (next.value === "+" || next.value === "-")))
      ) {
        const argument = this.parseUnary(true) as nunjucks.NodeType;
        right = new nunjucks.nodes.FunCall(token.lineno, token.colno, name, new nunjucks.nodes.NodeList(token.lineno, token.colno, [argument]));
      }
      const result = new nunjucks.nodes.Is(left.lineno, left.colno, left, right);
      return negate ? new nunjucks.nodes.Not(left.lineno, left.colno, result) : result;
    };
  }
  const originalPrimary = parserPrototype?.parsePrimary;
  if (parserPrototype && typeof originalPrimary === "function") {
    parserPrototype.parsePrimary = function (this: NunjucksParserInstance, ...args: unknown[]): unknown {
      const float = this.peekToken()?.type === nunjucks.lexer.TOKEN_FLOAT;
      const node = originalPrimary.call(this, ...args);
      if (float && node instanceof nunjucks.nodes.Literal) floatLiterals.add(node);
      return node;
    };
  }
  const originalParseFor = parserPrototype?.parseFor;
  if (parserPrototype && typeof originalParseFor === "function") {
    parserPrototype.parseFor = function (this: NunjucksParserInstance): unknown {
      const forToken = this.peekToken();
      if (forToken?.value !== "for") return (originalParseFor as (...args: unknown[]) => unknown).call(this);

      this.skipSymbol("for");
      const node = new nunjucks.nodes.For(forToken.lineno, forToken.colno);
      let name = this.parsePrimary();
      if (!(name instanceof nunjucks.nodes.Symbol)) return this.fail("parseFor: variable name expected for loop", forToken.lineno, forToken.colno);
      if (this.peekToken()?.type === nunjucks.lexer.TOKEN_COMMA) {
        const names = new nunjucks.nodes.Array(name.lineno, name.colno);
        names.addChild(name);
        while (this.skip(nunjucks.lexer.TOKEN_COMMA)) {
          const nextName = this.parsePrimary();
          if (!(nextName instanceof nunjucks.nodes.Symbol)) return this.fail("parseFor: variable name expected for loop", forToken.lineno, forToken.colno);
          names.addChild(nextName);
        }
        name = names;
      }
      node.name = name as nunjucks.nodes.Symbol | nunjucks.nodes.Array;
      if (!this.skipSymbol("in")) return this.fail('parseFor: expected "in" keyword for loop', forToken.lineno, forToken.colno);

      node.arr = this.parseOr() as typeof node.arr;
      const loopNode = node as nunjucks.nodes.For & { filterExpr?: unknown };
      if (this.skipSymbol("if")) loopNode.filterExpr = this.parseExpression();
      const recursive = this.skipSymbol("recursive");

      this.advanceAfterBlockEnd("for");
      node.body = this.parseUntilBlocks("endfor", "else");
      if (this.skipSymbol("else")) {
        this.advanceAfterBlockEnd("else");
        node.else_ = this.parseUntilBlocks("endfor");
      }
      this.advanceAfterBlockEnd();
      if (!recursive) return node;

      const targetSymbols = node.name instanceof nunjucks.nodes.Array ? (node.name.children as nunjucks.nodes.Symbol[]) : [node.name as nunjucks.nodes.Symbol];
      const targetCount = targetSymbols.length;
      const tupleEntry = targetCount > 1;
      const createCaller = (body: nunjucks.nodes.NodeList, includeLoop: boolean): nunjucks.nodes.Caller => {
        const arguments_ = new nunjucks.nodes.NodeList(forToken.lineno, forToken.colno);
        targetSymbols.forEach((target) => {
          arguments_.addChild(new nunjucks.nodes.Symbol(target.lineno, target.colno, target.value));
        });
        if (includeLoop) arguments_.addChild(new nunjucks.nodes.Symbol(forToken.lineno, forToken.colno, "loop"));
        const caller = new nunjucks.nodes.Caller(
          forToken.lineno,
          forToken.colno,
          new nunjucks.nodes.Symbol(forToken.lineno, forToken.colno, "caller"),
          arguments_,
          body,
        ) as nunjucks.nodes.Caller & { __dbtRecursiveLoopCaller?: boolean };
        if (includeLoop) caller.__dbtRecursiveLoopCaller = true;
        return caller;
      };
      const filterCaller =
        loopNode.filterExpr === undefined
          ? new nunjucks.nodes.Literal(forToken.lineno, forToken.colno, null)
          : createCaller(
              new nunjucks.nodes.NodeList(forToken.lineno, forToken.colno, [
                Object.assign(
                  new nunjucks.nodes.CallExtension(
                    "dbtRecursiveLoop",
                    "truthy",
                    new nunjucks.nodes.NodeList(forToken.lineno, forToken.colno, [loopNode.filterExpr as nunjucks.NodeType]),
                  ),
                  { autoescape: false },
                ),
              ]),
              false,
            );
      const elseCaller = node.else_
        ? createCaller(node.else_ as nunjucks.nodes.NodeList, false)
        : new nunjucks.nodes.Literal(forToken.lineno, forToken.colno, null);
      const extensionArguments = new nunjucks.nodes.NodeList(forToken.lineno, forToken.colno, [
        node.arr as nunjucks.NodeType,
        createCaller(node.body as nunjucks.nodes.NodeList, true),
        filterCaller,
        elseCaller,
        new nunjucks.nodes.Literal(forToken.lineno, forToken.colno, targetCount),
        new nunjucks.nodes.Literal(forToken.lineno, forToken.colno, tupleEntry),
      ]);
      return Object.assign(new nunjucks.nodes.CallExtension("dbtRecursiveLoop", "run", extensionArguments), { autoescape: false });
    };
  }

  const originalEmitLoopBindings = compilerPrototype._emitLoopBindings;
  if (typeof originalEmitLoopBindings === "function") {
    compilerPrototype._emitLoopBindings = function (this: NunjucksCompilerInstance, node: unknown, arr: string, index: string, length: string): unknown {
      const emitLoopBindings = originalEmitLoopBindings as (...args: unknown[]) => unknown;
      const result = emitLoopBindings.call(this, node, arr, index, length);
      const loopNode = node as { name?: { children?: unknown[] } };
      const tupleEntry = Array.isArray(loopNode.name?.children);
      const loopVariable = this._tmpid();
      this._emitLine(`frame.set("loop.depth", 1);`);
      this._emitLine(`frame.set("loop.depth0", 0);`);
      this._emitLine(`frame.set("loop.previtem", env.__dbtJinjaLoopItemAt(${arr}, ${index} - 1, ${tupleEntry}));`);
      this._emitLine(`frame.set("loop.nextitem", env.__dbtJinjaLoopItemAt(${arr}, ${index} + 1, ${tupleEntry}));`);
      this._emitLine(
        `frame.set("loop.cycle", function() { var values = Array.prototype.slice.call(arguments); return values.length ? values[${index} % values.length] : undefined; });`,
      );
      this._emitLine(`var ${loopVariable} = frame.get("loop");`);
      this._emitLine(`if (typeof ${loopVariable}.changed !== "function") {`);
      this._emitLine(`${loopVariable}.changed = (function() {`);
      this._emitLine(`var hasPrevious = false;`);
      this._emitLine(`var previousValues = [];`);
      this._emitLine(`return function() {`);
      this._emitLine(`var values = Array.prototype.slice.call(arguments);`);
      this._emitLine(`var changed = !hasPrevious || !env.__dbtJinjaLoopValuesEqual(previousValues, values);`);
      this._emitLine(`if (changed) { hasPrevious = true; previousValues = values; }`);
      this._emitLine(`return changed;`);
      this._emitLine(`};`);
      this._emitLine(`})();`);
      this._emitLine(`}`);
      return result;
    };
  }

  compilerPrototype.compileCallExtension = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown, async: unknown): unknown {
    const extensionNode = node as { extName?: unknown; prop?: unknown; lineno?: number; colno?: number };
    if (extensionNode.extName === "dbtLoopControl") {
      if (!this.__dbtLoopControlDepth) {
        return this.fail(`The ${String(extensionNode.prop)} tag must be inside a for loop`, extensionNode.lineno, extensionNode.colno);
      }
      if (this.__dbtRecursiveLoopControlDepth === this.__dbtLoopControlDepth) {
        const action = String(extensionNode.prop);
        if (action !== "break" && action !== "continue")
          return this.fail(`Unknown loop control ${JSON.stringify(action)}`, extensionNode.lineno, extensionNode.colno);
        if (typeof this.buffer !== "string" || this.buffer.length === 0) {
          return this.fail("Recursive loop control is outside a rendered template body", extensionNode.lineno, extensionNode.colno);
        }
        this._emitLine("frame = callerFrame;");
        this._emitLine(`return env.__dbtJinjaLoopControl(${JSON.stringify(action)}, ${this.buffer});`);
      } else {
        this._emitLine(`${String(extensionNode.prop)};`);
      }
      return;
    }
    return (originalCompileCallExtension as (...args: unknown[]) => unknown).call(this, node, frame, async);
  };

  const originalCompileFor = compilerPrototype.compileFor;
  if (typeof originalCompileFor === "function") {
    compilerPrototype.compileFor = function (this: NunjucksCompilerInstance, node: unknown, frame: unknown): unknown {
      const loopNode = node as { arr?: unknown; body?: unknown; filterExpr?: unknown; name?: { value?: unknown; children?: unknown[] } };
      const originalCompile = this.compile;
      const originalCompileExpression = this._compileExpression;
      this.compile = function (this: NunjucksCompilerInstance, child: unknown, childFrame: unknown): void {
        if (child !== loopNode.body) {
          originalCompile.call(this, child, childFrame);
          return;
        }
        const previousDepth = this.__dbtLoopControlDepth;
        this.__dbtLoopControlDepth = (previousDepth ?? 0) + 1;
        try {
          originalCompile.call(this, child, childFrame);
        } finally {
          if (previousDepth === undefined) delete this.__dbtLoopControlDepth;
          else this.__dbtLoopControlDepth = previousDepth;
        }
      };
      this._compileExpression = function (this: NunjucksCompilerInstance, expression: unknown, expressionFrame: unknown): void {
        if (expression !== loopNode.arr) {
          originalCompileExpression.call(this, expression, expressionFrame);
          return;
        }

        const tupleEntry = Array.isArray(loopNode.name?.children);
        if (loopNode.filterExpr !== undefined) {
          const itemVariable = this._tmpid();
          const filterFrame = (expressionFrame as NunjucksCompileFrame).push();
          if (tupleEntry) {
            loopNode.name?.children?.forEach((child, index) => {
              const name = (child as { value?: unknown }).value;
              if (typeof name === "string") filterFrame.set(name, `${itemVariable}[${index}]`);
            });
          } else if (typeof loopNode.name?.value === "string") {
            filterFrame.set(loopNode.name.value, itemVariable);
          }

          this._emit(`env.__dbtJinjaFilterLoop(`);
          originalCompileExpression.call(this, expression, expressionFrame);
          this._emit(`, function(${itemVariable}) { return Boolean(`);
          originalCompileExpression.call(this, loopNode.filterExpr, filterFrame);
          this._emit(`); }, ${tupleEntry})`);
          return;
        }

        this._emit(`env.__dbtJinjaLoopIterable(`);
        originalCompileExpression.call(this, expression, expressionFrame);
        this._emit(`, ${tupleEntry})`);
      };
      try {
        return (originalCompileFor as (...args: unknown[]) => unknown).call(this, node, frame);
      } finally {
        this.compile = originalCompile;
        this._compileExpression = originalCompileExpression;
      }
    };
  }

  for (const methodName of ["compileMacro", "compileCaller"]) {
    const originalCompileFunction = compilerPrototype[methodName];
    if (typeof originalCompileFunction !== "function") continue;
    compilerPrototype[methodName] = function (this: NunjucksCompilerInstance, ...args: unknown[]): unknown {
      const previousDepth = this.__dbtLoopControlDepth;
      const previousRecursiveDepth = this.__dbtRecursiveLoopControlDepth;
      const recursiveCaller =
        methodName === "compileCaller" && (args[0] as { __dbtRecursiveLoopCaller?: boolean } | undefined)?.__dbtRecursiveLoopCaller === true;
      if (recursiveCaller) {
        const recursiveDepth = (previousDepth ?? 0) + 1;
        this.__dbtLoopControlDepth = recursiveDepth;
        this.__dbtRecursiveLoopControlDepth = recursiveDepth;
        try {
          return (originalCompileFunction as (...args: unknown[]) => unknown).apply(this, args);
        } finally {
          if (previousDepth === undefined) delete this.__dbtLoopControlDepth;
          else this.__dbtLoopControlDepth = previousDepth;
          if (previousRecursiveDepth === undefined) delete this.__dbtRecursiveLoopControlDepth;
          else this.__dbtRecursiveLoopControlDepth = previousRecursiveDepth;
        }
      }

      this.__dbtLoopControlDepth = 0;
      delete this.__dbtRecursiveLoopControlDepth;
      try {
        return (originalCompileFunction as (...args: unknown[]) => unknown).apply(this, args);
      } finally {
        if (previousDepth === undefined) delete this.__dbtLoopControlDepth;
        else this.__dbtLoopControlDepth = previousDepth;
        if (previousRecursiveDepth === undefined) delete this.__dbtRecursiveLoopControlDepth;
        else this.__dbtRecursiveLoopControlDepth = previousRecursiveDepth;
      }
    };
  }

  compilerPrototype.__dbtJinjaCompilerCompatInstalled = true;
}

class DoExtension implements nunjucks.Extension {
  readonly tags = ["do"];

  parse(parser: nunjucks.parser.Parser, nodes: typeof nunjucks.nodes): nunjucks.nodes.CallExtension {
    const tag = parser.nextToken();
    if (!tag) return parser.fail("Unexpected end of input in do statement");
    const expression = parser.parseExpression();
    if (parser.peekToken()?.type !== nunjucks.lexer.TOKEN_BLOCK_END) {
      return parser.fail("do statement requires one expression", tag.lineno, tag.colno);
    }
    const arguments_ = new nodes.NodeList(expression.lineno, expression.colno, [expression]);
    parser.advanceAfterBlockEnd("do");
    return new nodes.CallExtension(this, "run", arguments_);
  }

  run(_context: unknown, _value: unknown): string {
    return "";
  }
}

class WithExtension implements nunjucks.Extension {
  readonly tags = ["with"];

  parse(parser: nunjucks.parser.Parser, nodes: typeof nunjucks.nodes): nunjucks.nodes.CallExtension {
    const tag = parser.nextToken();
    if (!tag) return parser.fail("Unexpected end of input in with statement");

    const names = new nodes.NodeList();
    const values = new nodes.NodeList();
    while (parser.peekToken()?.type !== nunjucks.lexer.TOKEN_BLOCK_END) {
      const name = parser.expect(nunjucks.lexer.TOKEN_SYMBOL);
      if (!parser.skipValue(nunjucks.lexer.TOKEN_OPERATOR, "=")) {
        return parser.fail("with assignments require =", name.lineno, name.colno);
      }
      names.addChild(new nodes.Symbol(name.lineno, name.colno, name.value));
      values.addChild(parser.parseExpression());
      if (!parser.skip(nunjucks.lexer.TOKEN_COMMA)) break;
    }
    if (parser.peekToken()?.type !== nunjucks.lexer.TOKEN_BLOCK_END) {
      return parser.fail("with statement requires name=value assignments", tag.lineno, tag.colno);
    }

    parser.advanceAfterBlockEnd("with");
    const body = parser.parseUntilBlocks("endwith");
    parser.advanceAfterBlockEnd();
    const callerName = new nodes.Symbol(tag.lineno, tag.colno, "caller");
    const caller = new nodes.Caller(tag.lineno, tag.colno, callerName, names, body);
    values.addChild(caller);
    return new nodes.CallExtension(this, "run", values);
  }

  run(_context: unknown, ...arguments_: unknown[]): unknown {
    const renderBody = arguments_.at(-1);
    if (typeof renderBody !== "function") return "";
    return renderBody(...arguments_.slice(0, -1));
  }
}

class AutoescapeExtension implements nunjucks.Extension {
  readonly tags = ["autoescape"];

  parse(parser: nunjucks.parser.Parser, nodes: typeof nunjucks.nodes): nunjucks.nodes.CallExtension {
    const tag = parser.nextToken();
    if (!tag) return parser.fail("Unexpected end of input in autoescape statement");

    const enabled = parser.parseExpression();
    if (parser.peekToken()?.type !== nunjucks.lexer.TOKEN_BLOCK_END) {
      return parser.fail("autoescape statement requires one expression", tag.lineno, tag.colno);
    }

    parser.advanceAfterBlockEnd("autoescape");
    const body = parser.parseUntilBlocks("endautoescape");
    parser.advanceAfterBlockEnd();

    const callerName = new nodes.Symbol(tag.lineno, tag.colno, "caller");
    const caller = new nodes.Caller(tag.lineno, tag.colno, callerName, new nodes.NodeList(), body);
    const arguments_ = new nodes.NodeList(enabled.lineno, enabled.colno, [enabled, caller]);
    return new nodes.CallExtension(this, "run", arguments_);
  }

  run(context: unknown, enabled: unknown, renderBody: unknown): unknown {
    if (typeof renderBody !== "function") return "";

    const renderContext = context as { env?: { opts?: { autoescape: boolean } } };
    const options = renderContext.env?.opts;
    if (!options) return (renderBody as () => unknown)();

    const previous = options.autoescape;
    options.autoescape = Boolean(enabled);
    try {
      return (renderBody as () => unknown)();
    } finally {
      options.autoescape = previous;
    }
  }
}

class LoopControlExtension implements nunjucks.Extension {
  readonly tags = ["break", "continue"];

  parse(parser: nunjucks.parser.Parser, nodes: typeof nunjucks.nodes): nunjucks.nodes.CallExtension {
    const tag = parser.nextToken();
    if (!tag) return parser.fail("Unexpected end of input in loop control statement");
    const tagName = typeof tag.value === "string" ? tag.value : tag.value.body;
    if (parser.peekToken()?.type !== nunjucks.lexer.TOKEN_BLOCK_END) {
      return parser.fail(`${tagName} statement does not accept arguments`, tag.lineno, tag.colno);
    }
    parser.advanceAfterBlockEnd(tagName);
    return new nodes.CallExtension("dbtLoopControl", tagName as LoopControl, new nodes.NodeList(tag.lineno, tag.colno, []));
  }

  run(): string {
    return "";
  }
}

export function installJinjaExtensions(environment: nunjucks.Environment): void {
  installJinjaCompilerCompatibility();
  const loopEnvironment = environment as DbtJinjaLoopEnvironment;
  loopEnvironment.__dbtJinjaLookup = jinjaPythonLookup;
  loopEnvironment.__dbtJinjaModulo = jinjaPythonModulo;
  loopEnvironment.__dbtJinjaText = jinjaPythonText;
  loopEnvironment.__dbtJinjaTuple = jinjaTuple;
  loopEnvironment.__dbtJinjaLoopIterable = jinjaLoopIterable;
  loopEnvironment.__dbtJinjaFilterLoop = jinjaFilterLoop;
  loopEnvironment.__dbtJinjaLoopItemAt = jinjaLoopItemAt;
  loopEnvironment.__dbtJinjaLoopValuesEqual = isDeepStrictEqual;
  loopEnvironment.__dbtJinjaLoopControl = (action, output) => ({ marker: recursiveLoopControlMarker, action, output });
  if (!environment.hasExtension("dbtDo")) environment.addExtension("dbtDo", new DoExtension());
  if (!environment.hasExtension("dbtWith")) environment.addExtension("dbtWith", new WithExtension());
  if (!environment.hasExtension("dbtAutoescape")) environment.addExtension("dbtAutoescape", new AutoescapeExtension());
  if (!environment.hasExtension("dbtLoopControl")) environment.addExtension("dbtLoopControl", new LoopControlExtension());
  if (!environment.hasExtension("dbtRecursiveLoop")) environment.addExtension("dbtRecursiveLoop", new RecursiveLoopExtension());
}
