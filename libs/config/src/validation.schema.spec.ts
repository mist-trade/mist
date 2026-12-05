import {
  backtestEnvSchema,
  isMockMode,
  mistEnvSchema,
  notificationEnvSchema,
  scheduleEnvSchema,
} from './validation.schema';

const baseEnv = {
  mysql_server_host: 'localhost',
  mysql_server_username: 'mist',
  mysql_server_password: 'mist',
  mysql_server_database: 'mist',
};

describe('mistEnvSchema data source configuration', () => {
  it.each(['qmt', 'QMT'])('accepts DEFAULT_DATA_SOURCE=%s', (source) => {
    const { error, value } = mistEnvSchema.validate({
      ...baseEnv,
      DEFAULT_DATA_SOURCE: source,
    });

    expect(error).toBeUndefined();
    expect(value.DEFAULT_DATA_SOURCE).toBe(source);
  });

  it.each(['mqmt', 'MINI_QMT'])(
    'rejects legacy DEFAULT_DATA_SOURCE=%s',
    (source) => {
      const { error } = mistEnvSchema.validate({
        ...baseEnv,
        DEFAULT_DATA_SOURCE: source,
      });

      expect(error?.message).toContain('DEFAULT_DATA_SOURCE');
    },
  );

  it('validates QMT historical bars base URL and keeps realtime client id', () => {
    const { error, value } = mistEnvSchema.validate({
      ...baseEnv,
      QMT_BASE_URL: 'http://127.0.0.1:9002',
      QMT_WS_CLIENT_ID: 'mist-backend-qmt-live',
      QMT_REALTIME_MODE: 'builtin',
    });

    expect(error).toBeUndefined();
    expect(value.QMT_BASE_URL).toBe('http://127.0.0.1:9002');
    expect(value.QMT_WS_CLIENT_ID).toBe('mist-backend-qmt-live');
    expect(value.TDX_REALTIME_MODE).toBe('builtin');
    expect(value.QMT_REALTIME_MODE).toBe('builtin');
  });

  it('defaults both realtime sources to builtin and rejects unknown modes', () => {
    const defaults = mistEnvSchema.validate(baseEnv);
    expect(defaults.error).toBeUndefined();
    expect(defaults.value.TDX_REALTIME_MODE).toBe('builtin');
    expect(defaults.value.QMT_REALTIME_MODE).toBe('builtin');

    const invalidTdx = mistEnvSchema.validate({
      ...baseEnv,
      TDX_REALTIME_MODE: 'legacy',
    });
    expect(invalidTdx.error?.message).toContain('TDX_REALTIME_MODE');

    const invalidQmt = mistEnvSchema.validate({
      ...baseEnv,
      QMT_REALTIME_MODE: 'legacy',
    });
    expect(invalidQmt.error?.message).toContain('QMT_REALTIME_MODE');
  });

  it('owns the realtime candle grace and queue defaults', () => {
    const { error, value } = mistEnvSchema.validate(baseEnv);

    expect(error).toBeUndefined();
    expect(value.REALTIME_CANDLE_GRACE_MS).toBe(5_000);
    expect(value.REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES).toBe(8);
    expect(value.REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL).toBe(256);
  });

  it.each([
    ['REALTIME_CANDLE_GRACE_MS', 999],
    ['REALTIME_CANDLE_GRACE_MS', 30_001],
    ['REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES', 0],
    ['REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES', 257],
    ['REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL', 15],
    ['REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL', 4_097],
  ])('rejects out-of-range %s=%s', (name, invalidValue) => {
    const { error } = mistEnvSchema.validate({
      ...baseEnv,
      [name]: invalidValue,
    });

    expect(error?.message).toContain(name);
  });

  it('rejects a global pending limit lower than the per-series limit', () => {
    const { error } = mistEnvSchema.validate({
      ...baseEnv,
      REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES: 32,
      REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL: 16,
    });

    expect(error?.message).toContain(
      'REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL must be greater than or equal to REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES',
    );
  });
});

describe('backtestEnvSchema runtime limits', () => {
  it('provides approved listener and admission defaults', () => {
    const { error, value } = backtestEnvSchema.validate(baseEnv);
    expect(error).toBeUndefined();
    expect(value.PORT).toBe(8004);
    expect(value.BACKTEST_RPC_PORT).toBe(8005);
    expect(value.BACKTEST_QUEUE_CAPACITY).toBe(8);
    expect(value.BACKTEST_CONCURRENCY).toBe(2);
    expect(value.BACKTEST_RUN_TIMEOUT_MS).toBe(1_800_000);
    expect(value.BACKTEST_EXECUTION_MODE).toBe('standard');
    expect(value.BACKTEST_MAX_BARS_PER_RUN).toBe(10_000_000);
  });

  it('validates mode-aware BACKTEST_MAX_BARS_PER_RUN limits across standard, portfolio, and unlimited', () => {
    const standardExplicit = backtestEnvSchema.validate({
      ...baseEnv,
      BACKTEST_EXECUTION_MODE: 'standard',
      BACKTEST_MAX_BARS_PER_RUN: 50_000_000,
    });
    expect(standardExplicit.error).toBeUndefined();
    expect(standardExplicit.value.BACKTEST_MAX_BARS_PER_RUN).toBe(50_000_000);

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        BACKTEST_EXECUTION_MODE: 'standard',
        BACKTEST_MAX_BARS_PER_RUN: 50_000_001,
      }).error?.message,
    ).toContain('BACKTEST_MAX_BARS_PER_RUN');

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        BACKTEST_EXECUTION_MODE: 'standard',
        BACKTEST_MAX_BARS_PER_RUN: 9_999,
      }).error?.message,
    ).toContain('BACKTEST_MAX_BARS_PER_RUN');

    const portfolioDefault = backtestEnvSchema.validate({
      ...baseEnv,
      BACKTEST_EXECUTION_MODE: 'portfolio',
    });
    expect(portfolioDefault.error).toBeUndefined();
    expect(portfolioDefault.value.BACKTEST_EXECUTION_MODE).toBe('portfolio');
    expect(portfolioDefault.value.BACKTEST_MAX_BARS_PER_RUN).toBe(50_000_000);

    const portfolioMax = backtestEnvSchema.validate({
      ...baseEnv,
      BACKTEST_EXECUTION_MODE: 'portfolio',
      BACKTEST_MAX_BARS_PER_RUN: 200_000_000,
    });
    expect(portfolioMax.error).toBeUndefined();
    expect(portfolioMax.value.BACKTEST_MAX_BARS_PER_RUN).toBe(200_000_000);

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        BACKTEST_EXECUTION_MODE: 'portfolio',
        BACKTEST_MAX_BARS_PER_RUN: 200_000_001,
      }).error?.message,
    ).toContain('BACKTEST_MAX_BARS_PER_RUN');

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        BACKTEST_EXECUTION_MODE: 'portfolio',
        BACKTEST_MAX_BARS_PER_RUN: 9_999,
      }).error?.message,
    ).toContain('BACKTEST_MAX_BARS_PER_RUN');

    const unlimitedDefault = backtestEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'development',
      BACKTEST_EXECUTION_MODE: 'unlimited',
    });
    expect(unlimitedDefault.error).toBeUndefined();
    expect(unlimitedDefault.value.BACKTEST_MAX_BARS_PER_RUN).toBe(0);

    const unlimitedFinite = backtestEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'test',
      BACKTEST_EXECUTION_MODE: 'unlimited',
      BACKTEST_MAX_BARS_PER_RUN: 150_000_000,
    });
    expect(unlimitedFinite.error).toBeUndefined();
    expect(unlimitedFinite.value.BACKTEST_MAX_BARS_PER_RUN).toBe(150_000_000);

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        NODE_ENV: 'development',
        BACKTEST_EXECUTION_MODE: 'unlimited',
        BACKTEST_MAX_BARS_PER_RUN: 5_000,
      }).error?.message,
    ).toContain('BACKTEST_MAX_BARS_PER_RUN');

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        NODE_ENV: 'production',
        BACKTEST_EXECUTION_MODE: 'unlimited',
      }).error?.message,
    ).toContain(
      'BACKTEST_EXECUTION_MODE=unlimited is forbidden when NODE_ENV=production',
    );

    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        BACKTEST_EXECUTION_MODE: 'hyper',
      }).error?.message,
    ).toContain('BACKTEST_EXECUTION_MODE');
  });

  it('rejects equal listener ports and out-of-range limits', () => {
    expect(
      backtestEnvSchema.validate({ ...baseEnv, PORT: 8005 }).error?.message,
    ).toContain('PORT and BACKTEST_RPC_PORT');
    expect(
      backtestEnvSchema.validate({ ...baseEnv, BACKTEST_QUEUE_CAPACITY: 65 })
        .error?.message,
    ).toContain('BACKTEST_QUEUE_CAPACITY');
    expect(
      backtestEnvSchema.validate({
        ...baseEnv,
        BACKTEST_RUN_TIMEOUT_MS: 59_999,
      }).error?.message,
    ).toContain('BACKTEST_RUN_TIMEOUT_MS');
  });
});

describe('mistEnvSchema backtest client defaults', () => {
  it('uses loopback defaults for local execution', () => {
    const { error, value } = mistEnvSchema.validate(baseEnv);
    expect(error).toBeUndefined();
    expect(value.BACKTEST_RPC_HOST).toBe('127.0.0.1');
    expect(value.BACKTEST_HEALTH_URL).toBe('http://127.0.0.1:8004/health');
    expect(value.BACKTEST_COMMAND_TIMEOUT_MS).toBe(3_000);
  });
});

describe('mistEnvSchema mock mode', () => {
  it('accepts MIST_MOCK_MODE=true without any mysql_server_* variables', () => {
    const { error, value } = mistEnvSchema.validate({
      MIST_MOCK_MODE: 'true',
    });
    expect(error).toBeUndefined();
    expect(value.MIST_MOCK_MODE).toBe('true');
  });

  it('accepts mock mode with mysql variables also present', () => {
    const { error } = mistEnvSchema.validate({
      ...baseEnv,
      MIST_MOCK_MODE: 'true',
    });
    expect(error).toBeUndefined();
  });

  it('defaults MIST_MOCK_MODE to false when unset', () => {
    const { error, value } = mistEnvSchema.validate(baseEnv);
    expect(error).toBeUndefined();
    expect(value.MIST_MOCK_MODE).toBe('false');
  });

  it('still requires mysql_server_* in production (MIST_MOCK_MODE unset)', () => {
    const { error } = mistEnvSchema.validate({});
    expect(error?.message).toContain('mysql_server_host');
  });

  it('rejects a non-boolean MIST_MOCK_MODE value', () => {
    const { error } = mistEnvSchema.validate({
      ...baseEnv,
      MIST_MOCK_MODE: 'yes',
    });
    expect(error?.message).toContain('MIST_MOCK_MODE');
  });

  it('keeps queue-limit relationship check in mock mode', () => {
    const { error } = mistEnvSchema.validate({
      MIST_MOCK_MODE: 'true',
      REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES: 32,
      REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL: 16,
    });
    expect(error?.message).toContain(
      'REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL must be greater than or equal to REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES',
    );
  });

  it('accepts empty, zero, and integer MIST_MOCK_CLOCK_OFFSET_MS in non-production', () => {
    for (const offset of ['', '0', '3600000', '-15000']) {
      const { error } = mistEnvSchema.validate({
        MIST_MOCK_MODE: 'true',
        NODE_ENV: 'development',
        MIST_MOCK_CLOCK_OFFSET_MS: offset,
      });
      expect(error).toBeUndefined();
    }

    const testEnv = mistEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'test',
      MIST_MOCK_MODE: 'true',
      MIST_MOCK_CLOCK_OFFSET_MS: '60000',
    });
    expect(testEnv.error).toBeUndefined();
  });

  it('rejects non-integer MIST_MOCK_CLOCK_OFFSET_MS', () => {
    for (const invalid of ['abc', '12.5', 'auto']) {
      const { error } = mistEnvSchema.validate({
        ...baseEnv,
        MIST_MOCK_CLOCK_OFFSET_MS: invalid,
      });
      expect(error?.message).toContain('MIST_MOCK_CLOCK_OFFSET_MS');
    }
  });

  it('forbids MIST_MOCK_MODE=true when NODE_ENV=production', () => {
    const { error } = mistEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'production',
      MIST_MOCK_MODE: 'true',
    });
    expect(error?.message).toContain(
      'MIST_MOCK_MODE=true is forbidden when NODE_ENV=production',
    );
  });

  it('forbids non-zero MIST_MOCK_CLOCK_OFFSET_MS when NODE_ENV=production', () => {
    const { error } = mistEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'production',
      MIST_MOCK_MODE: 'false',
      MIST_MOCK_CLOCK_OFFSET_MS: '3600000',
    });
    expect(error?.message).toContain(
      'Non-zero MIST_MOCK_CLOCK_OFFSET_MS is forbidden when NODE_ENV=production',
    );
  });

  it('allows unset, empty, or zero MIST_MOCK_CLOCK_OFFSET_MS when NODE_ENV=production', () => {
    for (const offset of [undefined, '', '0']) {
      const { error } = mistEnvSchema.validate({
        ...baseEnv,
        NODE_ENV: 'production',
        MIST_MOCK_MODE: 'false',
        ...(offset === undefined ? {} : { MIST_MOCK_CLOCK_OFFSET_MS: offset }),
      });
      expect(error).toBeUndefined();
    }
  });

  it('validates MIST_MOCK_CLOCK_SPEED and MIST_MOCK_CLOCK_ANCHOR_REAL_MS in non-production', () => {
    for (const speed of ['', '1', '2.5', '5']) {
      const { error, value } = mistEnvSchema.validate({
        MIST_MOCK_MODE: 'true',
        NODE_ENV: 'development',
        MIST_MOCK_CLOCK_SPEED: speed,
        MIST_MOCK_CLOCK_ANCHOR_REAL_MS: '1750000000000',
      });
      expect(error).toBeUndefined();
      expect(value.MIST_MOCK_CLOCK_SPEED).toBe(
        speed === '' ? 1 : Number(speed),
      );
    }

    for (const invalid of ['0', '-1', '5.1', 'NaN', 'Infinity', 'abc']) {
      const { error } = mistEnvSchema.validate({
        MIST_MOCK_MODE: 'true',
        NODE_ENV: 'development',
        MIST_MOCK_CLOCK_SPEED: invalid,
      });
      expect(error?.message).toContain('MIST_MOCK_CLOCK_SPEED');
    }

    const nonMockSpeed = mistEnvSchema.validate({
      ...baseEnv,
      MIST_MOCK_MODE: 'false',
      MIST_MOCK_CLOCK_SPEED: '2',
    });
    expect(nonMockSpeed.error?.message).toContain(
      'MIST_MOCK_CLOCK_SPEED != 1 requires MIST_MOCK_MODE=true',
    );
  });

  it('forbids MIST_MOCK_CLOCK_SPEED != 1 or MIST_MOCK_CLOCK_ANCHOR_REAL_MS when NODE_ENV=production', () => {
    const prodSpeed = mistEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'production',
      MIST_MOCK_MODE: 'false',
      MIST_MOCK_CLOCK_SPEED: '2',
    });
    expect(prodSpeed.error?.message).toContain(
      'MIST_MOCK_CLOCK_SPEED != 1 is forbidden when NODE_ENV=production',
    );

    const prodAnchor = mistEnvSchema.validate({
      ...baseEnv,
      NODE_ENV: 'production',
      MIST_MOCK_MODE: 'false',
      MIST_MOCK_CLOCK_ANCHOR_REAL_MS: '1750000000000',
    });
    expect(prodAnchor.error?.message).toContain(
      'MIST_MOCK_CLOCK_ANCHOR_REAL_MS is forbidden when NODE_ENV=production',
    );
  });
});

describe('isMockMode', () => {
  const original = process.env.MIST_MOCK_MODE;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.MIST_MOCK_MODE;
    } else {
      process.env.MIST_MOCK_MODE = original;
    }
  });

  it('returns true when MIST_MOCK_MODE=true', () => {
    process.env.MIST_MOCK_MODE = 'true';
    expect(isMockMode()).toBe(true);
  });

  it('returns false when MIST_MOCK_MODE=false', () => {
    process.env.MIST_MOCK_MODE = 'false';
    expect(isMockMode()).toBe(false);
  });

  it('returns false when MIST_MOCK_MODE is unset', () => {
    delete process.env.MIST_MOCK_MODE;
    expect(isMockMode()).toBe(false);
  });
});

describe('env wiring defaults (cleanup-dead-code-env-and-restore-ci)', () => {
  it('defaults subscription control timeouts and reconcile interval to code fallbacks', () => {
    const { error, value } = mistEnvSchema.validate(baseEnv);
    expect(error).toBeUndefined();
    expect(value.REALTIME_RECONCILE_INTERVAL_MS).toBe(60_000);
    expect(value.TDX_SUBSCRIPTION_CONTROL_TIMEOUT_MS).toBe(10_000);
    expect(value.QMT_SUBSCRIPTION_CONTROL_TIMEOUT_MS).toBe(10_000);
  });

  it('defaults pre-market inspection health endpoints', () => {
    const { error, value } = scheduleEnvSchema.validate(baseEnv);
    expect(error).toBeUndefined();
    expect(value.SIGNAL_HEALTH_URL).toBe('http://signal:8010/health');
    expect(value.BACKEND_HEALTH_URL).toBe('http://mist-backend:8001/health');
  });
});

describe('notificationEnvSchema Bark and dual-Feishu configuration', () => {
  const baseNotificationEnv = {
    ...baseEnv,
    MIST_REALTIME_REDIS_URL: 'redis://127.0.0.1:6379',
  };

  it('provides safe defaults when Bark and dual-Feishu env vars are omitted', () => {
    const { error, value } =
      notificationEnvSchema.validate(baseNotificationEnv);

    expect(error).toBeUndefined();
    expect(value.BARK_ENABLED).toBe(false);
    expect(value.BARK_SERVER_URL).toBe('');
    expect(value.BARK_DEVICE_KEY).toBe('');
    expect(value.BARK_AES_KEY).toBe('');
    expect(value.BARK_AES_IV).toBe('');
    expect(value.BARK_TIMEOUT_MS).toBe(3000);
    expect(value.FEISHU_TRADE_WEBHOOK_URL).toBe('');
    expect(value.FEISHU_TRADE_SECRET).toBe('');
    expect(value.FEISHU_OPS_WEBHOOK_URL).toBe('');
    expect(value.FEISHU_OPS_SECRET).toBe('');
    // Legacy Feishu keys remain intact with empty defaults for N-04 fallback
    expect(value.NOTIFICATION_FEISHU_WEBHOOK).toBe('');
    expect(value.NOTIFICATION_FEISHU_SECRET).toBe('');
    expect(value.OO_ALERT_FEISHU_WEBHOOK).toBe('');
    expect(value.OO_ALERT_FEISHU_SECRET).toBe('');
  });

  it('accepts valid Bark and dual-Feishu configuration', () => {
    const validAesKey = '0123456789abcdef0123456789abcdef';
    const validAesIv = '123456789012';
    const { error, value } = notificationEnvSchema.validate({
      ...baseNotificationEnv,
      BARK_ENABLED: true,
      BARK_SERVER_URL: 'http://100.69.134.7:8080',
      BARK_DEVICE_KEY: 'device-key-01',
      BARK_AES_KEY: validAesKey,
      BARK_AES_IV: validAesIv,
      BARK_TIMEOUT_MS: 5000,
      FEISHU_TRADE_WEBHOOK_URL:
        'https://open.feishu.cn/open-apis/bot/v2/hook/trade',
      FEISHU_TRADE_SECRET: 'trade-secret',
      FEISHU_OPS_WEBHOOK_URL:
        'https://open.feishu.cn/open-apis/bot/v2/hook/ops',
      FEISHU_OPS_SECRET: 'ops-secret',
    });

    expect(error).toBeUndefined();
    expect(value.BARK_ENABLED).toBe(true);
    expect(value.BARK_SERVER_URL).toBe('http://100.69.134.7:8080');
    expect(value.BARK_DEVICE_KEY).toBe('device-key-01');
    expect(value.BARK_AES_KEY).toBe(validAesKey);
    expect(value.BARK_AES_IV).toBe(validAesIv);
    expect(value.BARK_TIMEOUT_MS).toBe(5000);
    expect(value.FEISHU_TRADE_WEBHOOK_URL).toBe(
      'https://open.feishu.cn/open-apis/bot/v2/hook/trade',
    );
    expect(value.FEISHU_TRADE_SECRET).toBe('trade-secret');
    expect(value.FEISHU_OPS_WEBHOOK_URL).toBe(
      'https://open.feishu.cn/open-apis/bot/v2/hook/ops',
    );
    expect(value.FEISHU_OPS_SECRET).toBe('ops-secret');
  });

  it.each(['short-key', '0'.repeat(31), '0'.repeat(33)])(
    'rejects BARK_AES_KEY with length !== 32 (%s)',
    (invalidKey) => {
      const { error } = notificationEnvSchema.validate({
        ...baseNotificationEnv,
        BARK_AES_KEY: invalidKey,
      });

      expect(error?.message).toContain('BARK_AES_KEY');
    },
  );

  it.each(['short-iv', '0'.repeat(11), '0'.repeat(13)])(
    'rejects BARK_AES_IV with length !== 12 (%s)',
    (invalidIv) => {
      const { error } = notificationEnvSchema.validate({
        ...baseNotificationEnv,
        BARK_AES_IV: invalidIv,
      });

      expect(error?.message).toContain('BARK_AES_IV');
    },
  );

  it.each([0, -100, 1.5, 'not-a-number'])(
    'rejects non-positive-integer BARK_TIMEOUT_MS=%s',
    (invalidTimeout) => {
      const { error } = notificationEnvSchema.validate({
        ...baseNotificationEnv,
        BARK_TIMEOUT_MS: invalidTimeout,
      });

      expect(error?.message).toContain('BARK_TIMEOUT_MS');
    },
  );

  it.each([
    ['BARK_SERVER_URL', 'ftp://100.69.134.7:8080'],
    ['BARK_SERVER_URL', 'ws://100.69.134.7:8080'],
    ['FEISHU_TRADE_WEBHOOK_URL', 'ftp://open.feishu.cn/hook'],
    ['FEISHU_OPS_WEBHOOK_URL', 'redis://open.feishu.cn/hook'],
  ])('rejects invalid URL scheme for %s (%s)', (key, invalidUrl) => {
    const { error } = notificationEnvSchema.validate({
      ...baseNotificationEnv,
      [key]: invalidUrl,
    });

    expect(error?.message).toContain(key);
  });
});
