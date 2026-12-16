import { IsIn, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class StrategyFillReviewQueryDto {
  @IsOptional()
  @IsString()
  strategyId?: string;

  @IsOptional()
  @IsString()
  portfolioId?: string;

  @IsString()
  @IsNotEmpty()
  securityCode!: string;

  @IsIn(['1d', '5m'])
  period!: '1d' | '5m';

  @IsOptional()
  @IsString()
  startDate?: string;

  @IsOptional()
  @IsString()
  endDate?: string;
}
