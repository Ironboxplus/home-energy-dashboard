const DECIMAL_PATTERN = /^(-?)(\d+)(?:\.(\d+))?$/;

function decimalToInteger(value: number | string, decimals: number, label: string): number {
  const normalized = typeof value === "number" ? String(value) : value.trim();
  const match = DECIMAL_PATTERN.exec(normalized);
  if (!match) {
    throw new Error(`${label} must be a finite decimal string`);
  }

  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > decimals && /[1-9]/.test(fraction.slice(decimals))) {
    throw new Error(`${label} has more than ${decimals} supported decimal places`);
  }

  const scale = 10 ** decimals;
  const fractional = `${fraction.slice(0, decimals)}${"0".repeat(decimals)}`.slice(0, decimals);
  const integer = Number(whole) * scale + Number(fractional || "0");
  if (!Number.isSafeInteger(integer)) {
    throw new Error(`${label} is outside the SQLite integer-safe range`);
  }
  return sign === "-" ? -integer : integer;
}

export function kilowattHoursToWh(kwh: number | string): number {
  return decimalToInteger(kwh, 3, "kWh");
}

export function cnyToCents(cny: number | string): number {
  return decimalToInteger(cny, 2, "CNY");
}

export function wattsToW(watts: number | string): number {
  const parsed = decimalToInteger(watts, 0, "W");
  return parsed;
}

export function celsiusToTenthsC(celsius: number | string): number {
  return decimalToInteger(celsius, 1, "°C");
}

export function formatScaledInteger(value: number, decimals: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new Error("Stored value must be a safe integer");
  }
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  const scale = 10 ** decimals;
  const whole = Math.floor(absolute / scale);
  const fraction = String(absolute % scale).padStart(decimals, "0").replace(/0+$/, "");
  return fraction.length === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

export function whToKwhString(wh: number): string {
  return formatScaledInteger(wh, 3);
}

export function centsToCnyString(cents: number): string {
  return formatScaledInteger(cents, 2);
}

export function tenthsCToCelsiusString(tenths: number): string {
  return formatScaledInteger(tenths, 1);
}
