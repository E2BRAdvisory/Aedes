/** Number formatting of the Files tab (units follow the locale; the numbers themselves are rendered in JetBrains Mono). */

type Unit = 'byte' | 'kilobyte' | 'megabyte' | 'gigabyte';
const UNITS: readonly Unit[] = ['byte', 'kilobyte', 'megabyte', 'gigabyte'];

function scale(bytes: number): { value: number; unit: Unit } {
  let value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let i = 0;
  while (value >= 1000 && i < UNITS.length - 1) {
    value /= 1000;
    i++;
  }
  return { value, unit: UNITS[i] as Unit };
}

export function formatBytes(bytes: number): string {
  const { value, unit } = scale(bytes);
  return new Intl.NumberFormat(undefined, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: unit === 'byte' ? 0 : 1 }).format(value);
}

export function formatSpeed(bytesPerSecond: number): string {
  const { value, unit } = scale(bytesPerSecond);
  return new Intl.NumberFormat(undefined, { style: 'unit', unit: `${unit}-per-second`, unitDisplay: 'short', maximumFractionDigits: unit === 'byte' ? 0 : 1 }).format(value);
}

/** 0..100, integer, for `<progress>`. */
export function percentOf(bytes: number, size: number): number {
  return size > 0 ? Math.min(100, Math.max(0, Math.floor((bytes / size) * 100))) : 0;
}
