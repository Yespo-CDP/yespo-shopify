export const EVENT_MESSAGES = {
  ADD_API_KEY_SUCCESS: "ADD_API_KEY_SUCCESS",
  ADD_API_KEY_FAILED: "ADD_API_KEY_FAILED",
  ADD_DOMAIN_SUCCESS: "ADD_DOMAIN_SUCCESS",
  ADD_DOMAIN_FAILED: "ADD_DOMAIN_FAILED",
  INSERT_SITE_SCRIPT_SUCCESS: "INSERT_SITE_SCRIPT_SUCCESS",
  INSERT_SITE_SCRIPT_FAILED: "INSERT_SITE_SCRIPT_FAILED",
  GET_SCRIPT_SUCCESS: "GET_SCRIPT_SUCCESS",
  GET_SCRIPT_FAILED: "GET_SCRIPT_FAILED",
  ADD_WEB_PUSH_DOMAIN_SUCCESS: "ADD_WEB_PUSH_DOMAIN_SUCCESS",
  ADD_WEB_PUSH_DOMAIN_FAILED: "ADD_WEB_PUSH_DOMAIN_FAILED",
  GET_WEB_PUSH_SCRIPT_SUCCESS: "GET_WEB_PUSH_SCRIPT_SUCCESS",
  GET_WEB_PUSH_SCRIPT_FAILED: "GET_WEB_PUSH_SCRIPT_FAILED",
  INSERT_WEB_PUSH_SCRIPT_SUCCESS: "INSERT_WEB_PUSH_SCRIPT_SUCCESS",
  INSERT_WEB_PUSH_SCRIPT_FAILED: "INSERT_WEB_PUSH_SCRIPT_FAILED",
  ADD_SERVICE_WORKER_SUCCESS: "ADD_SERVICE_WORKER_SUCCESS",
  ADD_SERVICE_WORKER_FAILED: "ADD_SERVICE_WORKER_FAILED",
  DATA_SYNC_ENABLED: "DATA_SYNC_ENABLED",
  DATA_SYNC_DISABLED: "DATA_SYNC_DISABLED",
  DATA_SYNC_FAILED: "DATA_SYNC_FAILED",
  PRODUCT_SYNC_ENABLED: "PRODUCT_SYNC_ENABLED",
  PRODUCT_SYNC_DISABLED: "PRODUCT_SYNC_DISABLED",
  PRODUCT_SYNC_FAILED: "PRODUCT_SYNC_FAILED",
  SEND_CONTACTS_BULK_SUCCESS: "SEND_CONTACTS_BULK_SUCCESS",
  SEND_CONTACTS_BULK_FAILED: "SEND_CONTACTS_BULK_FAILED",
  SEND_ORDERS_BULK_SUCCESS: "SEND_ORDERS_BULK_SUCCESS",
  SEND_ORDERS_BULK_FAILED: "SEND_ORDERS_BULK_FAILED",
  SEND_PRODUCTS_BULK_SUCCESS: "SEND_PRODUCTS_BULK_SUCCESS",
  SEND_PRODUCT_VARIANTS_BULK_FAILED: "SEND_PRODUCT_VARIANTS_BULK_FAILED",
  DELETE_PRODUCTS_BULK_SUCCESS: "DELETE_PRODUCTS_BULK_SUCCESS",
  DELETE_PRODUCTS_BULK_FAILED: "DELETE_PRODUCTS_BULK_FAILED",
  WEB_TRACKING_ENABLED: "WEB_TRACKING_ENABLED",
  WEB_TRACKING_DISABLED: "WEB_TRACKING_DISABLED",
  WEB_TRACKING_FAILED: "WEB_TRACKING_FAILED",
  WEB_TRACKING_STATUSCART_SUCCESS: "WEB_TRACKING_STATUSCART_SUCCESS",
  WEB_TRACKING_STATUSCART_ERROR: "WEB_TRACKING_STATUSCART_ERROR",
  WEB_TRACKING_PURCHASED_ITEMS_SUCCESS: "WEB_TRACKING_PURCHASED_ITEMS_SUCCESS",
  WEB_TRACKING_PURCHASED_ITEMS_ERROR: "WEB_TRACKING_PURCHASED_ITEMS_ERROR",
  WEB_TRACKING_CUSTOMER_DATA_SUCCESS: "WEB_TRACKING_CUSTOMER_DATA_SUCCESS",
  WEB_TRACKING_CUSTOMER_DATA_ERROR: "WEB_TRACKING_CUSTOMER_DATA_ERROR",
  // custom logs
  CUSTOM_LOG_SEND_ACCESS_TOKEN_ERROR: "CUSTOM_LOG_SEND_ACCESS_TOKEN_ERROR",
  CUSTOM_LOG_SEND_ACCESS_TOKEN_SUCCESS: "CUSTOM_LOG_SEND_ACCESS_TOKEN_SUCCESS",
  CUSTOM_LOG_DELETE_ACCESS_TOKEN_ERROR: "CUSTOM_LOG_DELETE_ACCESS_TOKEN_ERROR",
  CUSTOM_LOG_DISCONNECT_ACCOUNT_ERROR: "CUSTOM_LOG_DISCONNECT_ACCOUNT_ERROR",
  CUSTOM_LOG_GET_ACCOUNT_INFO_ERROR: "CUSTOM_LOG_GET_ACCOUNT_INFO_ERROR",
  CUSTOM_LOG_GET_STORE_THEME_ERROR: "CUSTOM_LOG_GET_STORE_THEME_ERROR",
  CUSTOM_LOG_CHECK_THEME_EXTENSION_ERROR:
    "CUSTOM_LOG_CHECK_THEME_EXTENSION_ERROR",
  CUSTOM_LOG_CREATE_YESPO_ORDERS_SUCCESS:
    "CUSTOM_LOG_CREATE_YESPO_ORDERS_SUCCESS",
  CUSTOM_LOG_CREATE_YESPO_ORDERS_ERROR: "CUSTOM_LOG_CREATE_YESPO_ORDERS_ERROR",
  CUSTOM_LOG_DELETE_YESPO_CONTACTS_ERROR:
    "CUSTOM_LOG_DELETE_YESPO_CONTACTS_ERROR",
  CUSTOM_LOG_DELETE_YESPO_ORDERS_SUCCESS:
    "CUSTOM_LOG_DELETE_YESPO_ORDERS_SUCCESS",
  CUSTOM_LOG_DELETE_YESPO_ORDERS_ERROR: "CUSTOM_LOG_DELETE_YESPO_ORDERS_ERROR",
  CUSTOM_LOG_CHECK_SHOPIFY_MARKETS_ERROR:
    "CUSTOM_LOG_CHECK_SHOPIFY_MARKETS_ERROR",
  CUSTOM_LOG_APP_INBOX_MODE_ENABLED_ERROR:
    "CUSTOM_LOG_APP_INBOX_MODE_ENABLED_ERROR",
  CUSTOM_LOG_APP_INBOX_MODE_DISABLED_ERROR:
    "CUSTOM_LOG_APP_INBOX_MODE_DISABLED_ERROR",
  CUSTOM_LOG_SEND_PRODUCT_VARIANTS_ERROR:
    "CUSTOM_LOG_SEND_PRODUCT_VARIANTS_ERROR",
  CUSTOM_LOG_SEND_MARKET_PRODUCTS_SUCCESS:
    "CUSTOM_LOG_SEND_MARKET_PRODUCTS_SUCCESS",
  CUSTOM_LOG_SEND_MARKET_PRODUCTS_ERROR:
    "CUSTOM_LOG_SEND_MARKET_PRODUCTS_ERROR",
  CUSTOM_LOG_MARKET_SYNC_CLEANUP_SUCCESS:
    "CUSTOM_LOG_MARKET_SYNC_CLEANUP_SUCCESS",
  CUSTOM_LOG_MARKET_SYNC_CLEANUP_ERROR: "CUSTOM_LOG_MARKET_SYNC_CLEANUP_ERROR",
  CUSTOM_LOG_BULK_OPERATION_ERROR: "CUSTOM_LOG_BULK_OPERATION_ERROR",

  CREATE_CONTACT_SUCCESS: "CREATE_CONTACT_SUCCESS",
  CREATE_CONTACT_FAILED: "CREATE_CONTACT_FAILED",
  UPDATE_CONTACT_SUCCESS: "UPDATE_CONTACT_SUCCESS",
  UPDATE_CONTACT_FAILED: "UPDATE_CONTACT_FAILED",

  CUSTOM_LOG_UPDATE_YESPO_CONTACTS_SUCCESS:
    "CUSTOM_LOG_UPDATE_YESPO_CONTACTS_SUCCESS",
  CUSTOM_LOG_UPDATE_YESPO_CONTACTS_ERROR:
    "CUSTOM_LOG_UPDATE_YESPO_CONTACTS_ERROR",
} as const;

export type EventMessage = (typeof EVENT_MESSAGES)[keyof typeof EVENT_MESSAGES];

export const LOG_ORG_ID = 23948;

/**
 * Maximum number of market sync runs at once: the concurrency of the
 * data-sync-market worker. The cron enqueues every shop that is due, the rest
 * wait in the queue.
 */
export const MARKET_SYNC_MAX_CONCURRENT_SHOPS = 10;

/**
 * A shop's market sync is treated as "in progress" only while its newest
 * IN_PROGRESS MarketSyncLog is fresher than this. Older IN_PROGRESS rows are
 * considered stuck (e.g. a crashed/restarted worker) and let the cron pick the
 * shop up again.
 */
export const MARKET_SYNC_STALE_AFTER_MS = 5 * 60 * 60 * 1000;

/**
 * Minimum time between automatic (cron) market syncs for a shop. The cron skips
 * a shop where every existing country log is COMPLETE and newer than this. A
 * country without a log is not counted.
 * It is shorter than a day because it counts from when the previous run
 * finished, not from the tick: a shop that finished at 03:20 is picked up again
 * by the next 03:00 tick. Never-synced shops and shops with a country in ERROR
 * are not throttled. Post data-sync triggers bypass this interval entirely.
 */
export const MARKET_SYNC_MIN_INTERVAL_MS = 20 * 60 * 60 * 1000;

/**
 * BullMQ repeatable job pattern — runs once per day at 03:00 UTC, away from
 * the 00:00 EventData cleanup and at night for European shops.
 */
export const MARKET_SYNC_CRON_PATTERN = "0 3 * * *";

/**
 * BullMQ repeatable job pattern for expired EventData cleanup — once per day at 00:00 UTC.
 * The same job also deletes TmpMarketSync rows older than TMP_MARKET_SYNC_TTL_MS (24 h).
 */
export const DB_CLEANER_CRON_PATTERN = "0 0 * * *";

/** Daily product retry of every shop with product sync — 01:00 UTC, between db-cleaner and market sync. */
export const PRODUCT_RETRY_CRON_PATTERN = "0 1 * * *";

/** Every 5 minutes: keeps the Shopify access token stored in Yespo valid. */
export const YESPO_TOKEN_CRON_PATTERN = "*/5 * * * *";

/** The cron refreshes a token with less than this left; the old one stays valid until it expires. */
export const YESPO_TOKEN_REFRESH_BEFORE_MS = 20 * 60 * 1000;

/** A shop whose token in Yespo expired longer ago than this is retried once per this interval. */
export const YESPO_TOKEN_RETRY_PAUSE_MS = 60 * 60 * 1000;

/** A failed shop is reported to the Yespo log at most once per this interval. */
export const YESPO_TOKEN_LOG_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Failed sends (Yespo rejections) after which product retry stops sending a variant. */
export const PRODUCT_SYNC_MAX_RETRIES = 3;

/** Pause between Shopify Admin requests for retry jobs (cron and the script default). */
export const PRODUCT_RETRY_DEFAULT_DELAY_MS = 500;

/** Pause between Shopify Admin requests of data-sync and market sync jobs; the bucket reserve still applies. */
export const SYNC_MIN_REQUEST_INTERVAL_MS = 0;

/**
 * An IN_PROGRESS product sync log older than this is treated as left by a
 * crashed sync: product retry (cron and script) goes on instead of waiting.
 * A running sync writes the log after every page.
 */
export const PRODUCT_RETRY_STALE_LOG_MS = 24 * 60 * 60 * 1000;

/**
 * The DB cleaner cron deletes TmpMarketSync rows older than this. A market
 * sync deletes its own staging rows when a batch ends, so older rows are left
 * by a process that crashed or was killed. A batch's rows live for hours at
 * most, well below this, and a run restarted after MARKET_SYNC_STALE_AFTER_MS
 * stages its rows under a new batch id. Keep this value far above the longest
 * processing of one batch: processBatch reads the rows page by page, and
 * deleting them mid-run would leave presentByCountry incomplete, so variants
 * still in the catalog would be marked out of stock.
 */
export const TMP_MARKET_SYNC_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a product webhook job waits before it runs.
 * Shopify sends products/create and then products/update (image, inventory)
 * a few seconds apart. Each new webhook for the same product resets this
 * delay, so the worker fetches the product once, after those updates land.
 */
export const PRODUCT_WEBHOOK_DEBOUNCE_MS = 8_000;

/** Retries for a product webhook job after a transient Shopify or Yespo failure. */
export const PRODUCT_WEBHOOK_JOB_ATTEMPTS = 5;

/**
 * How many times `fetchWithErrorHandling` retries a request after the server
 * responds with HTTP 429 (Rate Limited) before giving up and throwing.
 */
export const RATE_LIMIT_MAX_RETRIES = 3;

/**
 * Fallback wait time before retrying a 429 response when the server does not
 * send a usable `Retry-After` header. Yespo limits to 60 req/min per siteId, so
 * a full minute is the safe default.
 */
export const RATE_LIMIT_DEFAULT_RETRY_AFTER_MS = 60 * 1000;

/**
 * Timeout for one `fetchWithErrorHandling` attempt (headers and body).
 * Each retry after a 429 gets a new timeout; the 429 wait is not counted.
 */
export const YESPO_FETCH_TIMEOUT_MS = 30 * 1000;
