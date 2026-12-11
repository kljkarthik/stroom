import * as Sentry from '@sentry/node';
import { config } from '../config/env';

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|jwt|auth|cookie|email|phone|mobile|card|payment|cvv|upi|pan|aadhaar|ssn|address|database_url|dsn|salt|hash/i;

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-forwarded-for',
  'x-real-ip',
  'x-origin-proxy-secret',
  'x-internal-bridge-secret',
]);

const EMAIL_VALUE_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const JWT_VALUE_REGEX = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const PHONE_VALUE_REGEX = /(?:\+?\d[\d\s\-().]{7,}\d)/g;

let monitoringInitialized = false;

/** Redacts email addresses, JWTs, and phone-like digit sequences inside arbitrary strings. */
export function redactSensitiveString(input: string): string {
  return input
    .replace(JWT_VALUE_REGEX, '[redacted-jwt]')
    .replace(EMAIL_VALUE_REGEX, '[redacted-email]')
    .replace(PHONE_VALUE_REGEX, '[redacted-number]');
}

/** Recursively scrubs sensitive keys and PII strings from objects before telemetry transmission. */
export function scrubTelemetryValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => scrubTelemetryValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[redacted]' : scrubTelemetryValue(val, depth + 1);
    }
    return out;
  }
  return '[unserializable]';
}

function scrubQueryString(raw?: string | Record<string, unknown> | Array<[string, string]>): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const cleaned = raw
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eqIdx = pair.indexOf('=');
      const key = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
      if (SENSITIVE_KEY_PATTERN.test(key)) return `${key}=[redacted]`;
      return redactSensitiveString(pair);
    })
    .join('&');
  return cleaned || undefined;
}

/**
 * Strips all customer PII, credentials, auth headers, cookies, and request bodies
 * from backend Sentry error events prior to transport.
 */
export function sanitizeServerSentryEvent<T extends Record<string, any>>(event: T): T {
  const sanitized: Record<string, any> = { ...event };
  delete sanitized.user;

  if (sanitized.request) {
    const reqCopy: Record<string, any> = {
      method: sanitized.request.method,
      url: sanitized.request.url ? redactSensitiveString(String(sanitized.request.url).split('?')[0]) : undefined,
      query_string: scrubQueryString(sanitized.request.query_string),
    };
    if (sanitized.request.headers && typeof sanitized.request.headers === 'object') {
      const safeHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(sanitized.request.headers)) {
        const lower = k.toLowerCase();
        safeHeaders[lower] = SENSITIVE_HEADER_KEYS.has(lower) || SENSITIVE_KEY_PATTERN.test(lower)
          ? '[redacted]'
          : redactSensitiveString(String(v));
      }
      reqCopy.headers = safeHeaders;
    }
    delete reqCopy.cookies;
    delete reqCopy.data;
    sanitized.request = reqCopy;
  }

  if (sanitized.exception?.values && Array.isArray(sanitized.exception.values)) {
    sanitized.exception = {
      ...sanitized.exception,
      values: sanitized.exception.values.map((ex: any) => ({
        ...ex,
        value: typeof ex?.value === 'string' ? redactSensitiveString(ex.value) : ex?.value,
      })),
    };
  }

  if (typeof sanitized.message === 'string') {
    sanitized.message = redactSensitiveString(sanitized.message);
  }
  if (sanitized.extra) {
    sanitized.extra = scrubTelemetryValue(sanitized.extra);
  }
  if (sanitized.contexts) {
    sanitized.contexts = scrubTelemetryValue(sanitized.contexts);
  }
  if (Array.isArray(sanitized.breadcrumbs)) {
    sanitized.breadcrumbs = sanitized.breadcrumbs.map((b: any) => sanitizeServerSentryBreadcrumb(b));
  }

  return sanitized as T;
}

/** Scrubs sensitive tokens or emails from server breadcrumbs. */
export function sanitizeServerSentryBreadcrumb<T extends Record<string, any>>(breadcrumb: T): T {
  const clean: Record<string, any> = { ...breadcrumb };
  if (typeof clean.message === 'string') {
    clean.message = redactSensitiveString(clean.message);
  }
  if (clean.data) {
    clean.data = scrubTelemetryValue(clean.data);
  }
  return clean as T;
}

/**
 * Initializes backend Sentry error monitoring only when SENTRY_DSN is explicitly configured.
 * Strictly disables PII capture, request bodies, and performance trace sampling on free tier.
 */
export function initServerMonitoring(): boolean {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn || config.isTest) {
    return false;
  }
  if (monitoringInitialized) {
    return true;
  }

  Sentry.init({
    dsn,
    environment: config.nodeEnv,
    release: process.env.RENDER_GIT_COMMIT || process.env.COMMIT_SHA || undefined,
    tracesSampleRate: 0,
    maxBreadcrumbs: 20,
    beforeSend(event) {
      return sanitizeServerSentryEvent(event as Record<string, any>) as typeof event;
    },
    beforeBreadcrumb(breadcrumb) {
      return sanitizeServerSentryBreadcrumb(breadcrumb as Record<string, any>) as typeof breadcrumb;
    },
  });

  monitoringInitialized = true;
  return true;
}

/** Captures unexpected 5xx server errors safely without transmitting PII. */
export function captureServerException(err: unknown, context?: { method?: string; path?: string; status?: number }): void {
  if (!monitoringInitialized) return;
  Sentry.withScope((scope) => {
    if (context?.method) scope.setTag('http.method', context.method);
    if (context?.path) scope.setTag('http.route', redactSensitiveString(context.path));
    if (typeof context?.status === 'number') scope.setTag('http.status_code', String(context.status));
    Sentry.captureException(err);
  });
}

export function isServerMonitoringEnabled(): boolean {
  return monitoringInitialized;
}
