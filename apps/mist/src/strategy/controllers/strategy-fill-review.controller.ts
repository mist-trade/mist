import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { StrategyFillReviewQueryDto } from '../dto/strategy-fill-review-query.dto';
import { StrategyFillReviewService } from '../services/strategy-fill-review.service';

@ApiTags('strategy fill reviews v1')
@Controller('v1/strategy-fill-reviews')
export class StrategyFillReviewController {
  constructor(private readonly fillReviewService: StrategyFillReviewService) {}

  @Get('strategies')
  @ApiOperation({ summary: 'List active portfolio strategies and securities' })
  async listStrategies() {
    return await this.fillReviewService.listActivePortfolioStrategies();
  }

  @Get()
  @ApiOperation({ summary: 'Get K-lines and virtual fill events for review' })
  async getFillReview(@Query() query: StrategyFillReviewQueryDto) {
    return await this.fillReviewService.getFillReview(query);
  }
}
