import type { ErrorRequestHandler, RequestHandler } from 'express';

export function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

export const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const candidate = Number(error?.status);
  const status = candidate >= 400 && candidate < 500 ? candidate : 500;
  if (status === 500) console.error('WebCat request failed', error instanceof Error ? error.stack : error);
  res.status(status).json({ error: status === 500 ? 'WebCat could not complete the request.' : error.message });
};

export function exactHost(expected: string): RequestHandler {
  return (req, res, next) => {
    if (req.headers.host?.toLowerCase() !== expected.toLowerCase()) {
      res.status(404).end();
      return;
    }
    next();
  };
}

export function browserOnly(origin: string): RequestHandler {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
        (req.get('Origin') === origin && req.get('X-WebCat-Request') === '1')) {
      next();
      return;
    }
    res.status(403).json({ error: 'This request must come from the WebCat dashboard.' });
  };
}

export const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
