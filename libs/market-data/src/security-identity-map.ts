import { normalizeSecurityCode } from '@app/utils';

const EXCHANGE_SUFFIX_PATTERN = /\.(SH|SZ|BJ|HK)$/;

export interface SecurityIdentityEntry {
  readonly securityId: number;
  readonly securityCode: string;
}

/**
 * Compares two security codes while respecting explicit exchange suffixes:
 * - `'000001.SH'` and `'000001.SZ'` never match;
 * - bare `'000001'` matches `'000001.SH'` via canonical 6-digit normalization.
 */
export function securityCodesMatch(left: string, right: string): boolean {
  const ua = left.trim().toUpperCase();
  const ub = right.trim().toUpperCase();
  if (!ua || !ub) return false;
  if (ua === ub) return true;
  const suffixA = ua.match(EXCHANGE_SUFFIX_PATTERN)?.[1];
  const suffixB = ub.match(EXCHANGE_SUFFIX_PATTERN)?.[1];
  if (suffixA && suffixB && suffixA !== suffixB) {
    return false;
  }
  return normalizeSecurityCode(ua) === normalizeSecurityCode(ub);
}

/**
 * Lightweight bidirectional mapping between `securityCode` and DB `securityId`
 * at persistence / realtime / legacy adapter boundaries.
 */
export class SecurityIdentityMap {
  private readonly codeById = new Map<number, string>();
  private readonly idByExactCode = new Map<string, number>();
  private readonly idByCanonicalCode = new Map<string, number | 'AMBIGUOUS'>();

  public static fromEntries(
    entries: Iterable<SecurityIdentityEntry>,
  ): SecurityIdentityMap {
    const map = new SecurityIdentityMap();
    map.registerMany(entries);
    return map;
  }

  public get size(): number {
    return this.codeById.size;
  }

  public register(securityId: number, securityCode: string): void {
    if (!Number.isSafeInteger(securityId) || securityId <= 0) {
      throw new TypeError(
        `SecurityIdentityMap: securityId must be a positive safe integer, got ${String(securityId)}`,
      );
    }
    const trimmed = typeof securityCode === 'string' ? securityCode.trim() : '';
    if (!trimmed) {
      throw new TypeError(
        'SecurityIdentityMap: securityCode must be a non-empty string',
      );
    }

    const upperExact = trimmed.toUpperCase();
    const canonical = normalizeSecurityCode(upperExact);

    const existingIdForExact = this.idByExactCode.get(upperExact);
    if (existingIdForExact !== undefined && existingIdForExact !== securityId) {
      throw new Error(
        `SecurityIdentityMap conflict: securityCode "${trimmed}" is already bound to securityId=${existingIdForExact}, cannot rebind to ${securityId}`,
      );
    }

    const existingCodeForId = this.codeById.get(securityId);
    if (existingCodeForId !== undefined) {
      const existingUpper = existingCodeForId.toUpperCase();
      const existingCanonical = normalizeSecurityCode(existingUpper);
      const existingSuffix = existingUpper.match(EXCHANGE_SUFFIX_PATTERN)?.[1];
      const newSuffix = upperExact.match(EXCHANGE_SUFFIX_PATTERN)?.[1];
      if (
        existingCanonical !== canonical ||
        (existingSuffix && newSuffix && existingSuffix !== newSuffix)
      ) {
        throw new Error(
          `SecurityIdentityMap conflict: securityId=${securityId} is already bound to "${existingCodeForId}", cannot rebind to "${trimmed}"`,
        );
      }
      // Prefer the more specific exchange-qualified code when upgrading bare -> suffixed
      if (!existingSuffix && newSuffix) {
        this.codeById.set(securityId, trimmed);
      }
    } else {
      this.codeById.set(securityId, trimmed);
    }

    this.idByExactCode.set(upperExact, securityId);

    const existingCanonicalId = this.idByCanonicalCode.get(canonical);
    if (existingCanonicalId === undefined) {
      this.idByCanonicalCode.set(canonical, securityId);
    } else if (
      existingCanonicalId !== 'AMBIGUOUS' &&
      existingCanonicalId !== securityId
    ) {
      this.idByCanonicalCode.set(canonical, 'AMBIGUOUS');
    }
  }

  public registerMany(entries: Iterable<SecurityIdentityEntry>): void {
    for (const entry of entries) {
      this.register(entry.securityId, entry.securityCode);
    }
  }

  public findId(securityCode: string): number | undefined {
    const trimmed = typeof securityCode === 'string' ? securityCode.trim() : '';
    if (!trimmed) return undefined;
    const upperExact = trimmed.toUpperCase();
    const exact = this.idByExactCode.get(upperExact);
    if (exact !== undefined) return exact;

    // Only fall back to canonical 6-digit lookup when caller did not collide with an ambiguous suffix
    const canonical = normalizeSecurityCode(upperExact);
    const byCanonical = this.idByCanonicalCode.get(canonical);
    if (typeof byCanonical === 'number') {
      const registeredUpper = this.codeById.get(byCanonical)?.toUpperCase();
      const registeredSuffix = registeredUpper?.match(
        EXCHANGE_SUFFIX_PATTERN,
      )?.[1];
      const requestedSuffix = upperExact.match(EXCHANGE_SUFFIX_PATTERN)?.[1];
      if (
        registeredSuffix &&
        requestedSuffix &&
        registeredSuffix !== requestedSuffix
      ) {
        return undefined;
      }
      return byCanonical;
    }
    return undefined;
  }

  public requireId(securityCode: string): number {
    const trimmed = typeof securityCode === 'string' ? securityCode.trim() : '';
    if (!trimmed) {
      throw new TypeError(
        'SecurityIdentityMap: securityCode must be a non-empty string',
      );
    }
    const upperExact = trimmed.toUpperCase();
    const exact = this.idByExactCode.get(upperExact);
    if (exact !== undefined) return exact;

    const canonical = normalizeSecurityCode(upperExact);
    const byCanonical = this.idByCanonicalCode.get(canonical);
    if (byCanonical === 'AMBIGUOUS') {
      throw new Error(
        `SecurityIdentityMap: ambiguous canonical securityCode "${securityCode}" matches multiple registered securityIds`,
      );
    }
    if (typeof byCanonical === 'number') {
      const registeredUpper = this.codeById.get(byCanonical)?.toUpperCase();
      const registeredSuffix = registeredUpper?.match(
        EXCHANGE_SUFFIX_PATTERN,
      )?.[1];
      const requestedSuffix = upperExact.match(EXCHANGE_SUFFIX_PATTERN)?.[1];
      if (
        !registeredSuffix ||
        !requestedSuffix ||
        registeredSuffix === requestedSuffix
      ) {
        return byCanonical;
      }
    }

    throw new Error(
      `SecurityIdentityMap: missing securityId mapping for securityCode "${securityCode}"`,
    );
  }

  public findCode(securityId: number): string | undefined {
    return this.codeById.get(securityId);
  }

  public requireCode(securityId: number): string {
    const code = this.codeById.get(securityId);
    if (!code) {
      throw new Error(
        `SecurityIdentityMap: missing securityCode mapping for securityId=${String(securityId)}`,
      );
    }
    return code;
  }

  public hasId(securityId: number): boolean {
    return this.codeById.has(securityId);
  }

  public hasCode(securityCode: string): boolean {
    return this.findId(securityCode) !== undefined;
  }

  public clear(): void {
    this.codeById.clear();
    this.idByExactCode.clear();
    this.idByCanonicalCode.clear();
  }
}
