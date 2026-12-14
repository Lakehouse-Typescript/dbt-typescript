export function toPercentileFraction(value: unknown, acceptPercentage: boolean): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value > 0 && value < 1) return value;
  if (acceptPercentage && value >= 1 && value <= 100) return value / 100;
  return undefined;
}
