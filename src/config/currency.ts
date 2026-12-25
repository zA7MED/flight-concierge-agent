// src/config/currency.ts

/**
 * Units of each currency per 1 USD. Used to convert our own USD fees and to compare
 * offers across currencies; airline fares are never converted for display.
 */
const UNITS_PER_USD: Record<string, number> = {
  USD: 1,
  // Pegged to the dollar
  AED: 3.6725,
  SAR: 3.75,
  QAR: 3.64,
  BHD: 0.376,
  OMR: 0.3845,
  JOD: 0.709,
  // Floating: approximate rates from 2026-12-25, refresh before going live
  KWD: 0.3115,
  EUR: 0.9343,
  GBP: 0.7823,
  EGP: 53.88,
  TRY: 51.62,
  INR: 92.95,
};

/**
 * Returns the units of a currency per 1 USD, or null when the currency is unsupported.
 */
export function getUnitsPerUsd(currency: string): number | null {
  return UNITS_PER_USD[currency.toUpperCase()] ?? null;
}
