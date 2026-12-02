import { Controller, Get, Logger, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiEnvelopeResponse } from '@app/transport/http';
import { TimezoneService } from '@app/timezone';
import { VisualCommandService } from '@app/visual-command';
import { prepareMarketData, type StrategyBar } from '@app/market-data';
import { type ChanK } from '@app/chancore';
import { IndicatorService } from '../indicator/indicator.service';
import { QueryVisualCommandsDto } from './dto/query-visual-commands.dto';
import { VisualCommandPayloadVo } from './vo/visual-command.vo';

const VISUAL_COMMANDS_THROTTLE_LIMIT = 20;
const VISUAL_COMMANDS_THROTTLE_TTL_MS = 60_000;

@ApiTags('visual')
@Controller('v1/visual')
export class VisualController {
  private readonly logger = new Logger(VisualController.name);

  constructor(
    private readonly visualCommandService: VisualCommandService,
    private readonly indicatorService: IndicatorService,
    private readonly timezoneService: TimezoneService,
  ) {}

  private toChanKlines(
    kEntities: readonly StrategyBar[],
    period: number,
    startDate: Date,
    endDate: Date,
    code: string,
    source?: string,
  ): ChanK[] {
    const sortedEntities = [...kEntities]
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
      .filter(
        (item, idx, arr) =>
          idx === 0 ||
          item.timestamp.getTime() !== arr[idx - 1].timestamp.getTime(),
      );
    const pipeline = prepareMarketData({
      rawBars: sortedEntities,
      period,
      requiredBars: sortedEntities.length || 1,
      windowStartAt: startDate,
      windowEndAt: endDate,
    });

    if (pipeline.droppedKlines > 0) {
      this.logger.warn(
        `visual pipeline dropped ${pipeline.droppedKlines}/${pipeline.requestedKlines} bars code=${code} period=${period} source=${source ?? 'default'} resolutions=${JSON.stringify(pipeline.diagnostics.resolutionCounts)}`,
      );
    }

    const result: ChanK[] = [];
    for (const bar of pipeline.projected) {
      const effective = bar.ohlc.effective;
      if (!effective) {
        continue;
      }
      result.push({
        id: result.length + 1,
        symbol: code,
        time: bar.rawBar.timestamp,
        open: effective.open,
        high: effective.high,
        low: effective.low,
        close: effective.close,
        volume: bar.volume.effective,
        amount: bar.amount.effective,
      });
    }
    return result;
  }

  @Get('commands')
  @Throttle({
    default: {
      limit: VISUAL_COMMANDS_THROTTLE_LIMIT,
      ttl: VISUAL_COMMANDS_THROTTLE_TTL_MS,
    },
  })
  @ApiOperation({
    summary: '获取统一绘图指令流',
    description:
      '供 QMT / TDX 终端极简执行器调用的通用绘图指令接口，按请求图层批量返回折线、区间带与买卖点标记。以时间窗口为唯一真源，不做 count 尾部裁剪。',
  })
  @ApiEnvelopeResponse({
    status: 200,
    description: '成功返回通用绘图指令集合',
    type: VisualCommandPayloadVo,
  })
  async getCommands(@Query() query: QueryVisualCommandsDto) {
    const now = new Date();
    const endDate = query.endDate
      ? this.timezoneService.parseDateString(query.endDate)
      : now;

    // Default to a 60-day window if no startDate is provided
    const startDate = query.startDate
      ? this.timezoneService.parseDateString(query.startDate)
      : new Date(endDate.getTime() - 60 * 24 * 3600 * 1000);

    const kEntities = await this.indicatorService.findKData({
      code: query.code,
      period: query.period,
      startDate,
      endDate,
    });

    const chanKlines = this.toChanKlines(
      kEntities,
      query.period,
      startDate,
      endDate,
      query.code,
    );

    const requestedLayers = query.layers
      ? query.layers.split(',').map((s) => s.trim())
      : ['chan'];

    return this.visualCommandService.generateCommands({
      code: query.code,
      period: query.period,
      source: 'canonical',
      klines: chanKlines,
      layers: requestedLayers,
      chanOptions: {
        filterFenxingContainment: query.filterFenxingContainment,
      },
    });
  }
}
