import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { SystemConfig } from './types';

/**
 * Default system configuration used as fallback when SSM is unavailable
 * or no valid configuration has been loaded yet.
 */
export const DEFAULT_CONFIG: SystemConfig = {
  version: '1.0.0',
  alarmSelectionMode: 'all',
  selectedAlarmNames: [],
  alarmFilters: [],
  dingtalkWebhooks: [],
  rcaTimeout: 300,
  retryPolicy: {
    maxRetries: 3,
    initialDelay: 5,
    backoffMultiplier: 2,
  },
  groupingWindow: 120,
  retentionDays: 90,
  frequencyCap: {
    enabled: false,
    maxPerDay: 3,
    utcOffsetHours: 8,
  },
};

/** Cache TTL in milliseconds (5 minutes). */
const CACHE_TTL_MS = 5 * 60 * 1000;

/** SSM parameter path for the system configuration. */
const SSM_PARAMETER_PATH = '/cloudwatch-alarm-auto-rca-dingtalk/config';

/**
 * Validates a SystemConfig object. Returns an array of validation error messages.
 * An empty array means the config is valid.
 */
export function validateConfig(config: unknown): string[] {
  const errors: string[] = [];

  if (!config || typeof config !== 'object') {
    errors.push('Configuration must be a non-null object');
    return errors;
  }

  const cfg = config as Record<string, unknown>;

  if (typeof cfg.version !== 'string' || cfg.version.trim() === '') {
    errors.push('version must be a non-empty string');
  }

  if (cfg.alarmSelectionMode !== 'all' && cfg.alarmSelectionMode !== 'custom') {
    errors.push('alarmSelectionMode must be "all" or "custom"');
  }

  if (cfg.alarmSelectionMode === 'custom') {
    if (!Array.isArray(cfg.selectedAlarmNames) || cfg.selectedAlarmNames.length === 0) {
      errors.push('selectedAlarmNames must be a non-empty array when alarmSelectionMode is "custom"');
    }
  }

  if (!Array.isArray(cfg.selectedAlarmNames)) {
    errors.push('selectedAlarmNames must be an array');
  }

  if (!Array.isArray(cfg.alarmFilters)) {
    errors.push('alarmFilters must be an array');
  }

  if (!Array.isArray(cfg.dingtalkWebhooks)) {
    errors.push('dingtalkWebhooks must be an array');
  }

  if (typeof cfg.rcaTimeout !== 'number' || cfg.rcaTimeout <= 0) {
    errors.push('rcaTimeout must be a positive number');
  }

  if (typeof cfg.groupingWindow !== 'number' || cfg.groupingWindow <= 0) {
    errors.push('groupingWindow must be a positive number');
  }

  if (typeof cfg.retentionDays !== 'number' || cfg.retentionDays <= 0) {
    errors.push('retentionDays must be a positive number');
  }

  if (!cfg.retryPolicy || typeof cfg.retryPolicy !== 'object') {
    errors.push('retryPolicy must be a non-null object');
  } else {
    const rp = cfg.retryPolicy as Record<string, unknown>;
    if (typeof rp.maxRetries !== 'number' || rp.maxRetries < 0) {
      errors.push('retryPolicy.maxRetries must be a non-negative number');
    }
    if (typeof rp.initialDelay !== 'number' || rp.initialDelay <= 0) {
      errors.push('retryPolicy.initialDelay must be a positive number');
    }
    if (typeof rp.backoffMultiplier !== 'number' || rp.backoffMultiplier <= 0) {
      errors.push('retryPolicy.backoffMultiplier must be a positive number');
    }
  }

  // frequencyCap is optional; validate only when present
  if (cfg.frequencyCap !== undefined) {
    if (typeof cfg.frequencyCap !== 'object' || cfg.frequencyCap === null) {
      errors.push('frequencyCap must be an object when present');
    } else {
      const fc = cfg.frequencyCap as Record<string, unknown>;
      if (typeof fc.enabled !== 'boolean') {
        errors.push('frequencyCap.enabled must be a boolean');
      }
      if (typeof fc.maxPerDay !== 'number' || fc.maxPerDay <= 0) {
        errors.push('frequencyCap.maxPerDay must be a positive number');
      }
      if (
        typeof fc.utcOffsetHours !== 'number' ||
        fc.utcOffsetHours < -12 ||
        fc.utcOffsetHours > 14
      ) {
        errors.push('frequencyCap.utcOffsetHours must be a number between -12 and 14');
      }
    }
  }

  return errors;
}

/**
 * ConfigManager reads configuration from SSM Parameter Store,
 * provides in-memory caching with a 5-minute TTL, and validates
 * configuration before accepting it.
 */
export class ConfigManager {
  private ssmClient: SSMClient;
  private parameterPath: string;
  private cachedConfig: SystemConfig;
  private lastFetchTime: number;
  private cacheTtlMs: number;

  constructor(options?: {
    ssmClient?: SSMClient;
    parameterPath?: string;
    cacheTtlMs?: number;
  }) {
    this.ssmClient = options?.ssmClient ?? new SSMClient({});
    this.parameterPath = options?.parameterPath ?? SSM_PARAMETER_PATH;
    this.cacheTtlMs = options?.cacheTtlMs ?? CACHE_TTL_MS;
    this.cachedConfig = DEFAULT_CONFIG;
    this.lastFetchTime = 0;
  }

  async getConfig(): Promise<SystemConfig> {
    if (this.isConfigStale()) {
      await this.refreshConfig();
    }
    return this.cachedConfig;
  }

  async refreshConfig(): Promise<void> {
    try {
      const command = new GetParameterCommand({
        Name: this.parameterPath,
        WithDecryption: true,
      });

      const response = await this.ssmClient.send(command);
      const paramValue = response.Parameter?.Value;

      if (!paramValue) {
        console.warn(
          '[ConfigManager] SSM parameter value is empty, retaining previous configuration'
        );
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(paramValue);
      } catch (parseError) {
        console.warn(
          '[ConfigManager] Failed to parse SSM parameter as JSON, retaining previous configuration',
          parseError
        );
        return;
      }

      const validationErrors = validateConfig(parsed);
      if (validationErrors.length > 0) {
        console.warn(
          '[ConfigManager] Configuration validation failed, retaining previous configuration. Errors:',
          validationErrors
        );
        return;
      }

      this.cachedConfig = parsed as SystemConfig;
      this.lastFetchTime = Date.now();
    } catch (error) {
      console.warn(
        '[ConfigManager] Failed to fetch configuration from SSM, retaining previous configuration',
        error
      );
    }
  }

  isConfigStale(): boolean {
    if (this.lastFetchTime === 0) {
      return true;
    }
    return Date.now() - this.lastFetchTime >= this.cacheTtlMs;
  }
}
