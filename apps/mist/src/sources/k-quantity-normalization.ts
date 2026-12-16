import { HttpException, HttpStatus } from '@nestjs/common';
import { Decimal8, normalizeExternalDecimalText } from '@app/decimal';

/**
 * QMT historical volume write-layer conversion:
 * provider-native lots → canonical shares (exact fixed-point ×100).
 * A non-integral lot count violates provider contract and fails closed.
 */
export function normalizeQmtVolume(value: string | null): string | null {
  if (value === null) return null;
  if (value.includes('.')) {
    throw new HttpException(
      'QMT_INVALID_FRACTIONAL_VOLUME: provider volume must be an integral lot count',
      HttpStatus.BAD_GATEWAY,
    );
  }
  return Decimal8.parseCanonical(value).scaleByUnit(100).formatCanonical();
}

/**
 * TDX historical quantity write-layer conversion:
 * provider-native 万元 → canonical yuan (exact fixed-point ×10000) for amount;
 * volume stays canonical share value.
 */
export function normalizeTdxBarQuantity(
  value: string | null,
  fieldName: 'volume' | 'amount',
): string | null {
  if (value === null) return null;
  const normalized = normalizeExternalDecimalText(value);
  if (fieldName === 'amount') {
    return Decimal8.parseCanonical(normalized)
      .scaleByUnit(10_000)
      .formatCanonical();
  }
  return normalized;
}
