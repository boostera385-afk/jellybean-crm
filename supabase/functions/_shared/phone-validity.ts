// Shared by the app (src/lib/phone-validity.ts re-exports it) and the
// lead-enrichment Edge Functions. No imports, so Deno can use it as is.

/** Ten digits for a US number, with a leading country code 1 removed. */
function normalizePhone(value: string | null | undefined): string {
  const digits = (value ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  return digits;
}

/**
 * Offline check of the North American numbering plan rules. It cannot say
 * whether a number is in service, only whether it can be a real US or Canadian
 * number at all. Returns a short reason when it cannot, otherwise null.
 * Numbers that are still being typed (fewer than 10 digits) return null.
 */
export function usPhoneProblem(value: string | null | undefined): string | null {
  const digits = normalizePhone(value);
  if (digits.length < 10) return null;
  if (digits.length > 10) return "Too many digits for a US number";

  const area = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  const line = digits.slice(6);

  if (/^(\d)\1{9}$/.test(digits)) return "All the same digit, likely a placeholder";
  if (area[0] === "0" || area[0] === "1") return "Area code can't start with 0 or 1";
  if (area[1] === "1" && area[2] === "1") return `${area} is a service code, not an area code`;
  if (area[1] === "9") return `Area code ${area} is not in use`;
  if (exchange[0] === "0" || exchange[0] === "1")
    return "The middle three digits can't start with 0 or 1";
  if (exchange[1] === "1" && exchange[2] === "1") return `${exchange} is a service code`;
  if (exchange === "555" && line.startsWith("01"))
    return "555-01xx numbers are reserved for fiction";
  return null;
}
