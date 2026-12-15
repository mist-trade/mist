/**
 * Canonical Cron Expressions for A-share Trading Pipeline (Asia/Shanghai).
 *
 * Single source of truth mapped 1:1 with active @Cron schedules across apps:
 * - 09:00 Pre-market serial pipeline (ex-dividend refresh -> gap fallback -> 6-dim inspection)
 * - 09:15 Subscription lifecycle Read-Before-Reset barrier
 * - 15:15 Post-market end-of-day K-line direct collection & completeness pipeline
 */

/** 09:00 Asia/Shanghai on exchange trading days (Monday - Friday). Pre-market serial pipeline. */
export const CRON_PRE_MARKET_PIPELINE_0900 = '0 0 9 * * 1-5';

/** 09:15 Asia/Shanghai on exchange trading days (Monday - Friday). Subscription lifecycle Read-Before-Reset barrier. */
export const CRON_SUBSCRIPTION_RESET_0915 = '0 15 9 * * 1-5';

/** 15:15 Asia/Shanghai on exchange trading days (Monday - Friday). Post-market end-of-day K-line reconciliation pipeline. */
export const CRON_POST_MARKET_RECONCILE_1515 = '0 15 15 * * 1-5';
