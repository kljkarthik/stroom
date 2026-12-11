import { Request, Response, NextFunction } from 'express';
import { config } from '../config/env';
import { captureServerException, redactSensitiveString } from '../services/monitoringService';

/**
 * Sets hardened HTTP security headers across all API and static responses.
 */
export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  if (config.isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * Enforces stricter per-route JSON request body byte limits without interfering with multipart uploads.
 */
export function createJsonPayloadLimit(maxBytes: number, routeLabel = 'API') {
  return (req: Request, res: Response, next: NextFunction) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return res.status(413).json({
        error: `${routeLabel} request payload exceeds maximum allowed size (${Math.round(maxBytes / 1024)} KB).`,
      });
    }
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      const approxBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
      if (approxBytes > maxBytes) {
        return res.status(413).json({
          error: `${routeLabel} request payload exceeds maximum allowed size (${Math.round(maxBytes / 1024)} KB).`,
        });
      }
    }
    next();
  };
}

/**
 * Final Express error handler preventing uncaught stack traces from leaking to clients.
 */
export function globalErrorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  const isMalformedJson = err instanceof SyntaxError && 'body' in err;
  const isTooLarge = err?.type === 'entity.too.large';
  const status = isTooLarge
    ? 413
    : isMalformedJson
    ? 400
    : typeof err?.status === 'number' && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  const safePath = redactSensitiveString(req.path || '/');
  const safeMessage = isMalformedJson
    ? 'Malformed JSON request body.'
    : isTooLarge
    ? 'Request payload exceeds maximum allowed size (1 MB).'
    : redactSensitiveString(String(err?.message || 'Internal server error'));

  console.error('[STROOM Unhandled Error]', {
    method: req.method,
    path: safePath,
    status,
    message: safeMessage,
    ...(status >= 500 && !config.isProduction && err?.stack
      ? { stack: redactSensitiveString(String(err.stack)) }
      : {}),
  });

  if (isTooLarge) {
    return res.status(413).json({ error: 'Request payload exceeds maximum allowed size (1 MB).' });
  }
  if (isMalformedJson) {
    return res.status(400).json({ error: 'Malformed JSON request body.' });
  }

  if (status >= 500) {
    captureServerException(err, { method: req.method, path: safePath, status });
  }

  return res.status(status).json({
    error: config.isProduction && status >= 500 ? 'Internal server error' : safeMessage,
  });
}
