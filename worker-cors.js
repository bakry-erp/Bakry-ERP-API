const DEFAULT_APP_ORIGIN = 'https://bakry-erp.github.io';
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_HEADERS = new Set(['authorization', 'content-type']);

function normalizeOrigin(value) {
  try {
    const url = new URL(String(value || '').trim());
    const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !localHttp) return '';
    if (url.username || url.password) return '';
    return url.origin;
  } catch { return ''; }
}

export function getTrustedOrigins(appOrigin) {
  const origins = new Set([DEFAULT_APP_ORIGIN]);
  for (const item of String(appOrigin || '').split(',')) {
    const origin = normalizeOrigin(item);
    if (origin) origins.add(origin);
  }
  return origins;
}

export function getWorkerCorsHeaders(request, appOrigin) {
  const origin = request?.headers?.get?.('Origin') || '';
  if (!origin || !getTrustedOrigins(appOrigin).has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': 'X-Request-Id',
    'Vary': 'Origin'
  };
}

export function createWorkerPreflightResponse(request, appOrigin) {
  if (request?.method !== 'OPTIONS') return null;
  const origin = request.headers.get('Origin') || '';
  if (!origin) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  if (!getTrustedOrigins(appOrigin).has(origin)) {
    return new Response(JSON.stringify({ error: 'origin_not_allowed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': 'Origin' }
    });
  }

  const requestedMethod = String(request.headers.get('Access-Control-Request-Method') || '').toUpperCase();
  if (requestedMethod && !ALLOWED_METHODS.has(requestedMethod)) {
    return new Response(JSON.stringify({ error: 'cors_method_not_allowed' }), {
      status: 405,
      headers: { ...getWorkerCorsHeaders(request, appOrigin), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  const requestedHeaders = String(request.headers.get('Access-Control-Request-Headers') || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  if (requestedHeaders.some(header => !ALLOWED_HEADERS.has(header))) {
    return new Response(JSON.stringify({ error: 'cors_header_not_allowed' }), {
      status: 403,
      headers: { ...getWorkerCorsHeaders(request, appOrigin), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  return new Response(null, {
    status: 204,
    headers: {
      ...getWorkerCorsHeaders(request, appOrigin),
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '600',
      'Cache-Control': 'no-store'
    }
  });
}
