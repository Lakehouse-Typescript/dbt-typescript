export const JINJA_IDENTIFIER_PATTERN = String.raw`[\p{XID_Start}_][\p{XID_Continue}_]*`;
export const JINJA_IDENTIFIER_RE = new RegExp(`^${JINJA_IDENTIFIER_PATTERN}$`, "u");

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
