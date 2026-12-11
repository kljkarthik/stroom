import * as Sentry from '@sentry/react';

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|jwt|auth|cookie|email|phone|mobile|card|payment|cvv|upi|pan|aadhaar|address/i;
const EMAIL_VALUE_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const JWT_VALUE_REGEX = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const PHONE_VALUE_REGEX = /(?:\+?\d[\d\s\-().]{7,}\d)/g;

let clientMonitoringEnabled = false;

/** Redacts JWTs, email addresses, and phone numbers inside client telemetry strings. */
export function redactClientString(input: string): string {
  return input
    .replace(JWT_VALUE_REGEX, '[redacted-jwt]')
    .replace(EMAIL_VALUE_REGEX, '[redacted-email]')
    .replace(PHONE_VALUE_REGEX, '[redacted-number]');
}

/** Strips sensitive query params and #member= hash fragments from URLs before telemetry. */
export function sanitizeClientUrl(rawUrl?: string): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  try {
    const parsed = new URL(rawUrl, 'https://strangersroom.in');
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0].split('#')[0];
  }
}

/**
 * Strips customer PII, auth headers, tokens, query/hash payloads, and sensitive form data
 * from frontend Sentry error events before transport.
 */
export function sanitizeClientSentryEvent<T extends Record<string, any>>(event: T): T {
  const clean: Record<string, any> = { ...event };
  delete clean.user;

  if (clean.request) {
    clean.request = {
      url: sanitizeClientUrl(clean.request.url),
    };
  }

  if (clean.exception?.values && Array.isArray(clean.exception.values)) {
    clean.exception = {
      ...clean.exception,
      values: clean.exception.values.map((ex: any) => ({
        ...ex,
        value: typeof ex?.value === 'string' ? redactClientString(ex.value) : ex?.value,
      })),
    };
  }

  if (typeof clean.message === 'string') {
    clean.message = redactClientString(clean.message);
  }

  if (Array.isArray(clean.breadcrumbs)) {
    clean.breadcrumbs = clean.breadcrumbs
      .map((b: any) => sanitizeClientSentryBreadcrumb(b))
      .filter(Boolean);
  }

  if (clean.extra && typeof clean.extra === 'object') {
    const safeExtra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(clean.extra)) {
      safeExtra[k] = SENSITIVE_KEY_PATTERN.test(k)
        ? '[redacted]'
        : typeof v === 'string'
        ? redactClientString(v)
        : v;
    }
    clean.extra = safeExtra;
  }

  return clean as T;
}

/** Drops form/input DOM breadcrumbs and scrubs URLs/messages on navigation/fetch breadcrumbs. */
export function sanitizeClientSentryBreadcrumb<T extends Record<string, any>>(breadcrumb: T): T | null {
  if (!breadcrumb) return null;
  if (breadcrumb.category === 'ui.input' || breadcrumb.category === 'console') {
    return null;
  }
  const clean: Record<string, any> = { ...breadcrumb };
  if (typeof clean.message === 'string') {
    clean.message = redactClientString(clean.message);
  }
  if (clean.data && typeof clean.data === 'object') {
    const safeData: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(clean.data)) {
      if (k === 'url' || k === 'from' || k === 'to') {
        safeData[k] = typeof v === 'string' ? sanitizeClientUrl(v) : v;
      } else if (SENSITIVE_KEY_PATTERN.test(k) || k === 'requestBody' || k === 'responseBody') {
        safeData[k] = '[redacted]';
      } else if (typeof v === 'string') {
        safeData[k] = redactClientString(v);
      } else {
        safeData[k] = v;
      }
    }
    clean.data = safeData;
  }
  return clean as T;
}

/**
 * Initializes Sentry browser error monitoring only when VITE_SENTRY_DSN is set.
 * Session replay, performance tracing, and default PII collection remain strictly disabled.
 */
export function initClientMonitoring(): boolean {
  const dsn = (import.meta as any).env?.VITE_SENTRY_DSN?.trim?.();
  if (!dsn) {
    return false;
  }
  if (clientMonitoringEnabled) {
    return true;
  }

  Sentry.init({
    dsn,
    environment: (import.meta as any).env?.MODE || 'production',
    release: (import.meta as any).env?.VITE_COMMIT_SHA || undefined,
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    maxBreadcrumbs: 15,
    integrations: (defaults) => defaults.filter((integration) => !/Replay|Feedback|BrowserTracing/i.test(integration.name)),
    beforeSend(event) {
      return sanitizeClientSentryEvent(event as Record<string, any>) as typeof event;
    },
    beforeBreadcrumb(breadcrumb) {
      return sanitizeClientSentryBreadcrumb(breadcrumb as Record<string, any>) as typeof breadcrumb | null;
    },
  });

  clientMonitoringEnabled = true;
  return true;
}

/** Safely captures an unexpected UI exception without attaching user PII. */
export function captureClientException(error: unknown, componentStack?: string): void {
  if (!clientMonitoringEnabled) return;
  Sentry.withScope((scope) => {
    if (componentStack) {
      scope.setExtra('componentStack', redactClientString(componentStack).slice(0, 2000));
    }
    Sentry.captureException(error);
  });
}
