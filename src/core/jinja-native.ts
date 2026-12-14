import { randomUUID } from "node:crypto";
import nunjucks from "nunjucks";

const NATIVE_CAPTURE_FILTER = "__dbt_capture_native_value";

interface NativeCapture {
  captured: boolean;
  value: unknown;
}

export function installNativeJinjaCaptureFilter(environment: nunjucks.Environment): void {
  environment.addFilter(NATIVE_CAPTURE_FILTER, (value: unknown, capture: unknown) => {
    if (typeof capture !== "object" || capture === null || Array.isArray(capture)) return "";
    const state = capture as NativeCapture;
    state.value = value instanceof nunjucks.runtime.SafeString ? value.toString() : value;
    state.captured = true;
    return "";
  });
}

export function renderNativeJinjaExpression(
  environment: nunjucks.Environment,
  expression: string,
  context: Record<string, unknown>
): unknown {
  const captureName = `__dbt_native_capture_${randomUUID().replaceAll("-", "")}`;
  const capture: NativeCapture = { captured: false, value: undefined };
  environment.renderString(`{{ ${expression} | ${NATIVE_CAPTURE_FILTER}(${captureName}) }}`, {
    ...context,
    [captureName]: capture
  });
  if (!capture.captured) throw new Error("Jinja expression did not produce a native value");
  return capture.value;
}
