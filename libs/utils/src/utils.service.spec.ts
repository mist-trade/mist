import * as http from 'node:http';
import { Test, TestingModule } from '@nestjs/testing';
import { UtilsService } from './utils.service';
import axios, { AxiosError } from 'axios';

jest.mock('axios', () => ({
  create: jest.fn(),
}));

const mockedAxiosCreate = axios.create as jest.MockedFunction<
  typeof axios.create
>;

describe('UtilsService', () => {
  let service: UtilsService;
  let mockRequest: jest.Mock;
  let responseErrorHandler:
    | ((error: AxiosError) => Promise<unknown>)
    | undefined;

  beforeEach(async () => {
    mockedAxiosCreate.mockReset();
    mockRequest = jest.fn();
    responseErrorHandler = undefined;
    mockedAxiosCreate.mockReturnValue({
      get: jest.fn(),
      request: mockRequest,
      interceptors: {
        response: {
          use: jest.fn((_onFulfilled, onRejected) => {
            responseErrorHandler = onRejected;
            return 0;
          }),
        },
      },
    } as unknown as ReturnType<typeof axios.create>);

    const module: TestingModule = await Test.createTestingModule({
      providers: [UtilsService],
    }).compile();

    service = module.get<UtilsService>(UtilsService);
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createAxiosInstance', () => {
    it('creates an Axios instance with keep-alive httpAgent, 20MB caps, and default timeout', () => {
      const instance = service.createAxiosInstance();

      expect(mockedAxiosCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          timeout: 10000,
          maxContentLength: 20 * 1024 * 1024,
          maxBodyLength: 20 * 1024 * 1024,
          httpAgent: expect.any(http.Agent),
        }),
      );
      const passedConfig = mockedAxiosCreate.mock.calls[0]?.[0];
      const agent = passedConfig?.httpAgent as http.Agent & {
        keepAlive: boolean;
        keepAliveMsecs: number;
      };
      expect(agent.keepAlive).toBe(true);
      expect(agent.maxSockets).toBe(16);
      expect(agent.maxFreeSockets).toBe(8);
      expect(agent.keepAliveMsecs).toBe(1000);
      expect(instance).toBe(mockedAxiosCreate.mock.results[0].value);
    });

    it('allows callers to override the timeout and base URL', () => {
      service.createAxiosInstance({
        baseURL: 'http://datasource.local:9001',
        timeout: 30000,
      });

      expect(mockedAxiosCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          timeout: 30000,
          baseURL: 'http://datasource.local:9001',
          maxContentLength: 20 * 1024 * 1024,
          maxBodyLength: 20 * 1024 * 1024,
          httpAgent: expect.any(http.Agent),
        }),
      );
    });

    it('retries idempotent /v1/bars/query requests once on ECONNRESET and EPIPE', async () => {
      service.createAxiosInstance({ baseURL: 'http://datasource.local:9001' });
      expect(responseErrorHandler).toBeDefined();

      mockRequest.mockResolvedValueOnce({ data: { ok: true } });
      const resetConfig: Record<string, unknown> = {
        url: '/v1/bars/query',
        baseURL: 'http://datasource.local:9001',
        method: 'post',
      };
      const resetError = {
        code: 'ECONNRESET',
        config: resetConfig,
      } as unknown as AxiosError;

      await expect(responseErrorHandler!(resetError)).resolves.toEqual({
        data: { ok: true },
      });
      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(resetConfig.__mistSocketRetried).toBe(true);

      // Second failure on already-retried request must NOT retry again
      await expect(responseErrorHandler!(resetError)).rejects.toBe(resetError);
      expect(mockRequest).toHaveBeenCalledTimes(1);

      // EPIPE on first attempt retries once
      mockRequest.mockResolvedValueOnce({ data: { retriedPipe: true } });
      const pipeConfig: Record<string, unknown> = {
        url: 'http://datasource.local:9001/v1/bars/query?source=qmt',
        method: 'post',
      };
      const pipeError = {
        code: 'EPIPE',
        config: pipeConfig,
      } as unknown as AxiosError;
      await expect(responseErrorHandler!(pipeError)).resolves.toEqual({
        data: { retriedPipe: true },
      });
      expect(mockRequest).toHaveBeenCalledTimes(2);
    });

    it('does not retry non-idempotent paths or non-socket errors', async () => {
      service.createAxiosInstance();
      expect(responseErrorHandler).toBeDefined();

      const nonIdempotentError = {
        code: 'ECONNRESET',
        config: { url: '/v1/orders/submit', method: 'post' },
      } as unknown as AxiosError;
      await expect(responseErrorHandler!(nonIdempotentError)).rejects.toBe(
        nonIdempotentError,
      );

      const timeoutError = {
        code: 'ECONNABORTED',
        config: { url: '/v1/bars/query', method: 'post' },
      } as unknown as AxiosError;
      await expect(responseErrorHandler!(timeoutError)).rejects.toBe(
        timeoutError,
      );
      expect(mockRequest).not.toHaveBeenCalled();
    });
  });
});
