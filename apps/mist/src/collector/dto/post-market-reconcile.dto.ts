import { BadRequestException } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

export const POST_MARKET_RECONCILE_TRADING_DAY_REGEX =
  /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

const BEIJING_START_OF_DAY_SUFFIX = 'T00:00:00+08:00';

/**
 * 校验并归一化盘后补水核验目标交易日（支持 YYYY-MM-DD / YYYYMMDD）。
 * 返回以 Asia/Shanghai 零点构造的 UTC epoch Date。
 */
export function parsePostMarketReconcileTradingDay(raw: unknown): Date {
  if (
    typeof raw !== 'string' ||
    !POST_MARKET_RECONCILE_TRADING_DAY_REGEX.test(raw)
  ) {
    throw new BadRequestException(
      `Invalid tradingDay format: ${JSON.stringify(raw)}. Expected YYYY-MM-DD or YYYYMMDD`,
    );
  }

  const iso =
    raw.length === 8
      ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
      : raw;
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    throw new BadRequestException(`Invalid tradingDay calendar date: "${raw}"`);
  }

  return new Date(`${iso}${BEIJING_START_OF_DAY_SUFFIX}`);
}

export class PostMarketReconcileDto {
  @ApiPropertyOptional({
    description: '目标交易日（支持 YYYY-MM-DD 或 YYYYMMDD，不传默认当日）',
    example: '2026-12-23',
  })
  @IsOptional()
  @IsString({ message: 'tradingDay 必须是字符串' })
  @Matches(POST_MARKET_RECONCILE_TRADING_DAY_REGEX, {
    message: 'tradingDay 格式必须是 YYYY-MM-DD 或 YYYYMMDD',
  })
  tradingDay?: string;
}
