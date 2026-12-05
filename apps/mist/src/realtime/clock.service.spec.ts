import { Clock } from './clock.service';

describe('Clock', () => {
  it('returns a positive epoch millisecond value close to Date.now()', () => {
    const clock = new Clock();
    const before = Date.now();
    const value = clock.now();
    const after = Date.now();

    expect(value).toBeGreaterThanOrEqual(before);
    expect(value).toBeLessThanOrEqual(after);
  });

  it('produces a Date instance consistent with now()', () => {
    const clock = new Clock();
    const ms = clock.now();
    const date = clock.nowDate();

    expect(date.getTime()).toBeGreaterThanOrEqual(ms);
    expect(date.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('derives nowDate from an overridden now for deterministic tests', () => {
    const fixed = 1_750_000_000_000;
    const fake = new (class extends Clock {
      override now(): number {
        return fixed;
      }
    })();

    expect(fake.now()).toBe(fixed);
    expect(fake.nowDate().getTime()).toBe(fixed);
  });

  it('applies MIST_MOCK_CLOCK_OFFSET_MS in mock mode', () => {
    process.env.MIST_MOCK_MODE = 'true';
    process.env.MIST_MOCK_CLOCK_OFFSET_MS = '3600000';
    try {
      const clock = new Clock();
      const before = Date.now();
      const value = clock.now();
      const after = Date.now();

      expect(value).toBeGreaterThanOrEqual(before + 3_600_000);
      expect(value).toBeLessThanOrEqual(after + 3_600_000);
    } finally {
      delete process.env.MIST_MOCK_MODE;
      delete process.env.MIST_MOCK_CLOCK_OFFSET_MS;
    }
  });

  it('keeps real wall-clock time when the offset is unset or zero', () => {
    process.env.MIST_MOCK_MODE = 'true';
    process.env.MIST_MOCK_CLOCK_OFFSET_MS = '0';
    try {
      const clock = new Clock();
      expect(clock.now()).toBeLessThanOrEqual(Date.now());
    } finally {
      delete process.env.MIST_MOCK_MODE;
      delete process.env.MIST_MOCK_CLOCK_OFFSET_MS;
    }
  });

  it('ignores the offset outside mock mode', () => {
    process.env.MIST_MOCK_CLOCK_OFFSET_MS = '3600000';
    try {
      const clock = new Clock();
      expect(clock.now()).toBeLessThanOrEqual(Date.now());
    } finally {
      delete process.env.MIST_MOCK_CLOCK_OFFSET_MS;
    }
  });

  it('throws in production when MIST_MOCK_MODE=true or non-zero offset is set', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      process.env.MIST_MOCK_MODE = 'true';
      expect(() => new Clock()).toThrow('NODE_ENV=production');
      delete process.env.MIST_MOCK_MODE;

      process.env.MIST_MOCK_CLOCK_OFFSET_MS = '1000';
      expect(() => new Clock()).toThrow('NODE_ENV=production');

      process.env.MIST_MOCK_CLOCK_OFFSET_MS = '-60000';
      expect(() => new Clock()).toThrow('NODE_ENV=production');

      process.env.MIST_MOCK_CLOCK_OFFSET_MS = '0';
      expect(() => new Clock()).not.toThrow();

      process.env.MIST_MOCK_CLOCK_OFFSET_MS = '';
      expect(() => new Clock()).not.toThrow();

      process.env.MIST_MOCK_CLOCK_SPEED = '2';
      expect(() => new Clock()).toThrow('NODE_ENV=production');
      process.env.MIST_MOCK_CLOCK_SPEED = '1';
      expect(() => new Clock()).not.toThrow();
      delete process.env.MIST_MOCK_CLOCK_SPEED;

      process.env.MIST_MOCK_CLOCK_ANCHOR_REAL_MS = '1750000000000';
      expect(() => new Clock()).toThrow('NODE_ENV=production');
      delete process.env.MIST_MOCK_CLOCK_ANCHOR_REAL_MS;
    } finally {
      delete process.env.MIST_MOCK_MODE;
      delete process.env.MIST_MOCK_CLOCK_OFFSET_MS;
      delete process.env.MIST_MOCK_CLOCK_SPEED;
      delete process.env.MIST_MOCK_CLOCK_ANCHOR_REAL_MS;
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });

  it('keeps speed=1 behavior identical to legacy realNow + offsetMs', () => {
    process.env.MIST_MOCK_MODE = 'true';
    process.env.MIST_MOCK_CLOCK_OFFSET_MS = '-60000';
    process.env.MIST_MOCK_CLOCK_SPEED = '1';
    const spy = jest.spyOn(Date, 'now').mockReturnValue(1_750_000_000_000);
    try {
      const clock = new Clock();
      expect(clock.getSpeed()).toBe(1);
      expect(clock.now()).toBe(1_750_000_000_000 - 60_000);
      spy.mockReturnValue(1_750_000_001_000);
      expect(clock.now()).toBe(1_750_000_001_000 - 60_000);
    } finally {
      spy.mockRestore();
      delete process.env.MIST_MOCK_MODE;
      delete process.env.MIST_MOCK_CLOCK_OFFSET_MS;
      delete process.env.MIST_MOCK_CLOCK_SPEED;
    }
  });

  it('scales elapsed time by MIST_MOCK_CLOCK_SPEED=5 with explicit anchor and negative offset', () => {
    const anchor = 1_750_000_000_000;
    const offset = -3_600_000;
    process.env.MIST_MOCK_MODE = 'true';
    process.env.MIST_MOCK_CLOCK_OFFSET_MS = String(offset);
    process.env.MIST_MOCK_CLOCK_SPEED = '5';
    process.env.MIST_MOCK_CLOCK_ANCHOR_REAL_MS = String(anchor);
    const spy = jest.spyOn(Date, 'now').mockReturnValue(anchor);
    try {
      const clock = new Clock();
      expect(clock.getSpeed()).toBe(5);
      const t0 = clock.now();
      expect(t0).toBe(anchor + offset);

      spy.mockReturnValue(anchor + 1_000);
      const t1 = clock.now();
      expect(t1 - t0).toBe(5_000);
      expect(t1).toBe(anchor + offset + 5_000);
    } finally {
      spy.mockRestore();
      delete process.env.MIST_MOCK_MODE;
      delete process.env.MIST_MOCK_CLOCK_OFFSET_MS;
      delete process.env.MIST_MOCK_CLOCK_SPEED;
      delete process.env.MIST_MOCK_CLOCK_ANCHOR_REAL_MS;
    }
  });

  it('rejects out-of-range or invalid MIST_MOCK_CLOCK_SPEED and speed != 1 outside mock mode', () => {
    process.env.MIST_MOCK_MODE = 'true';
    try {
      for (const invalid of ['0', '-1', '5.1', 'NaN', 'Infinity', 'abc']) {
        process.env.MIST_MOCK_CLOCK_SPEED = invalid;
        expect(() => new Clock()).toThrow('MIST_MOCK_CLOCK_SPEED');
      }
      process.env.MIST_MOCK_CLOCK_SPEED = '2.5';
      expect(new Clock().getSpeed()).toBe(2.5);
    } finally {
      delete process.env.MIST_MOCK_MODE;
      delete process.env.MIST_MOCK_CLOCK_SPEED;
    }

    process.env.MIST_MOCK_CLOCK_SPEED = '2';
    try {
      expect(() => new Clock()).toThrow('MIST_MOCK_MODE=true');
    } finally {
      delete process.env.MIST_MOCK_CLOCK_SPEED;
    }
  });
});
