import * as http from 'node:http';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import type {
  AxiosError,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';

const DEFAULT_AXIOS_TIMEOUT_MS = 10_000;
const HTTP_AGENT_MAX_SOCKETS = 16;
const HTTP_AGENT_MAX_FREE_SOCKETS = 8;
const HTTP_AGENT_KEEP_ALIVE_MSECS = 1_000;
const BYTES_PER_KIB = 1024;
const AXIOS_MAX_PAYLOAD_MIB = 20;
const AXIOS_MAX_CONTENT_LENGTH_BYTES =
  AXIOS_MAX_PAYLOAD_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
const AXIOS_MAX_BODY_LENGTH_BYTES =
  AXIOS_MAX_PAYLOAD_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
const IDEMPOTENT_BARS_QUERY_SUFFIX = '/v1/bars/query';
const FALLBACK_URL_ORIGIN = 'http://localhost';
const RETRYABLE_SOCKET_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE']);

interface RetryableAxiosRequestConfig extends InternalAxiosRequestConfig {
  __mistSocketRetried?: boolean;
}

function isIdempotentBarsQueryPath(url?: string, baseURL?: string): boolean {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url, baseURL || FALLBACK_URL_ORIGIN);
    return parsed.pathname.endsWith(IDEMPOTENT_BARS_QUERY_SUFFIX);
  } catch {
    const pathOnly = url.split('?')[0] ?? '';
    return pathOnly.endsWith(IDEMPOTENT_BARS_QUERY_SUFFIX);
  }
}

@Injectable()
export class UtilsService implements OnModuleDestroy {
  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: HTTP_AGENT_MAX_SOCKETS,
    maxFreeSockets: HTTP_AGENT_MAX_FREE_SOCKETS,
    keepAliveMsecs: HTTP_AGENT_KEEP_ALIVE_MSECS,
  });

  onModuleDestroy(): void {
    this.httpAgent.destroy();
  }

  /**
   * Create axios instance with common configuration
   * @param config Axios configuration
   * @returns Configured axios instance
   */
  createAxiosInstance(config: AxiosRequestConfig = {}): AxiosInstance {
    const instance = axios.create({
      timeout: config.timeout ?? DEFAULT_AXIOS_TIMEOUT_MS,
      httpAgent: this.httpAgent,
      maxContentLength: AXIOS_MAX_CONTENT_LENGTH_BYTES,
      maxBodyLength: AXIOS_MAX_BODY_LENGTH_BYTES,
      ...config,
    });

    if (typeof instance.interceptors?.response?.use === 'function') {
      instance.interceptors.response.use(
        (response) => response,
        (error: AxiosError) => {
          const retryConfig = error?.config as
            | RetryableAxiosRequestConfig
            | undefined;
          if (
            typeof error?.code === 'string' &&
            RETRYABLE_SOCKET_ERROR_CODES.has(error.code) &&
            retryConfig &&
            !retryConfig.__mistSocketRetried &&
            isIdempotentBarsQueryPath(retryConfig.url, retryConfig.baseURL)
          ) {
            retryConfig.__mistSocketRetried = true;
            return instance.request(retryConfig);
          }
          return Promise.reject(error);
        },
      );
    }

    return instance;
  }
}
