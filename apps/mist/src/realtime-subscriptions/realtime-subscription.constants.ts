import { DataSource } from '@app/shared-data';

export const REALTIME_SUBSCRIPTION_SOURCES = [
  DataSource.TDX,
  DataSource.QMT,
] as const;

export type RealtimeSubscriptionSource =
  (typeof REALTIME_SUBSCRIPTION_SOURCES)[number];

export const REALTIME_ACTIVE_CAPACITY_LIMIT = 20;

/** runtime_configs key for the automatic-reconciliation switch. */
export const RUNTIME_CONFIG_AUTO_RECONCILE =
  'realtime_subscription_auto_reconcile';

export const REALTIME_ASSIGNMENT_SECURITY_UNIQUE =
  'uq_realtime_subscription_assignments_security';
export const REALTIME_ASSIGNMENT_SOURCE_CONFIG_UNIQUE =
  'uq_realtime_subscription_assignments_source_config';
export const SECURITY_CODE_UNIQUE = 'uq_securities_code';
