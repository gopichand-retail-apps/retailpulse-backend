import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { AccessError, createAccessService } from './access.service.mjs';
import { createAnalyticsRepository } from './analytics.repository.mjs';
import { APP_VERSION } from './app-version.mjs';
import { handleApiRequest } from './api-routes.mjs';
import { createHostGuard, parseAllowedHosts } from './host-guard.mjs';
import { loadModel } from './model.mjs';
import { getAllowedOrigins, getTraceId, readRequestId, sendCsv, sendJson, writeLog } from './http-utils.mjs';

function createRequestContext(response, requestId) {
  const state = {
    responseStatus: 500,
    errorCode: undefined,
    subjectId: undefined,
  };
  return {
    requestId,
    routeTemplate: '/api/v1/unmatched',
    get responseStatus() {
      return state.responseStatus;
    },
    get errorCode() {
      return state.errorCode;
    },
    get subjectId() {
      return state.subjectId;
    },
    setSubject: (subjectId) => {
      state.subjectId = subjectId;
    },
    setHeader: (name, value) => response.setHeader(name, value),
    complete: (status, body) => {
      state.responseStatus = status;
      state.errorCode = status >= 400 ? body?.error?.code : undefined;
      sendJson(response, status, body);
    },
    completeCsv: (status, csv, filename) => {
      state.responseStatus = status;
      sendCsv(response, status, csv, filename);
    },
    completeNoContent: () => {
      state.responseStatus = 204;
    },
    completeEmpty: (status) => {
      state.responseStatus = status;
      response.writeHead(status);
      response.end();
    },
  };
}

function setSecurityHeaders(response, requestId, traceId) {
  response.setHeader('X-Request-ID', requestId);
  response.setHeader('X-Trace-ID', traceId);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Vary', 'Origin');
}

function applyCors({ request, response, context, model, allowedOrigins }) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!allowedOrigins.includes(origin)) {
    context.complete(403, {
      error: {
        code: 'ORIGIN_NOT_ALLOWED',
        message: model.copy.errors.originNotAllowed,
        requestId: context.requestId,
      },
    });
    return false;
  }

  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  response.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Idempotency-Key, X-Request-ID, traceparent',
  );
  response.setHeader('Access-Control-Expose-Headers', 'X-Request-ID, X-Trace-ID');
  return true;
}

function handleOptions(response, context) {
  context.completeNoContent();
  response.writeHead(204);
  response.end();
}

function handleAccessError(error, context, model) {
  if (error.status === 401) context.setHeader('WWW-Authenticate', 'Bearer');
  if (error.retryAfterSeconds !== undefined) context.setHeader('Retry-After', String(error.retryAfterSeconds));
  context.complete(error.status, {
    error: { code: error.code, message: model.copy.errors[error.messageKey], requestId: context.requestId },
  });
}

function handleApiError(error, context, model) {
  if (error instanceof AccessError) {
    handleAccessError(error, context, model);
    return;
  }
  const status = Number.isInteger(error.status) ? error.status : 500;
  const code = status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 400 ? 'INVALID_JSON' : 'INTERNAL_ERROR';
  context.complete(status, {
    error: {
      code,
      message: status === 500 ? model.copy.errors.server : model.copy.errors.invalidRequest,
      requestId: context.requestId,
    },
  });
}

function writeRequestLog(request, context, traceId, startedAt) {
  const { responseStatus, errorCode, requestId, routeTemplate, subjectId } = context;
  writeLog({
    level: responseStatus >= 500 ? 'ERROR' : responseStatus >= 400 ? 'WARN' : 'INFO',
    service: 'retailpulse-api',
    version: APP_VERSION,
    eventName: responseStatus >= 400 ? 'api.request.failed' : 'api.request.completed',
    requestId,
    traceId,
    method: request.method,
    routeTemplate,
    status: responseStatus,
    durationMs: Math.round(performance.now() - startedAt),
    outcome: responseStatus < 400 ? 'success' : 'failure',
    ...(errorCode ? { errorCode } : {}),
    ...(subjectId ? { subjectId } : {}),
  });
}

function refuseForeignHost(context, model) {
  context.complete(421, {
    error: { code: 'HOST_NOT_ALLOWED', message: model.copy.errors.hostNotAllowed, requestId: context.requestId },
  });
}

async function handleHttpRequest({ request, response, services }) {
  const { model, repository, accessService, allowedOrigins, isHostAllowed } = services;
  const startedAt = performance.now();
  const requestId = readRequestId(request.headers['x-request-id']);
  const traceId = getTraceId(request.headers.traceparent);
  const context = createRequestContext(response, requestId);
  setSecurityHeaders(response, requestId, traceId);

  try {
    if (!isHostAllowed(request.headers.host)) {
      refuseForeignHost(context, model);
      return;
    }
    if (!applyCors({ request, response, context, model, allowedOrigins })) return;
    if (request.method === 'OPTIONS') {
      handleOptions(response, context);
      return;
    }
    await handleApiRequest({ request, response, context, model, repository, accessService });
  } catch (error) {
    handleApiError(error, context, model);
  } finally {
    writeRequestLog(request, context, traceId, startedAt);
  }
}

export function createApiServer({
  databasePath = 'data/retailpulse.sqlite',
  model = loadModel(),
  profile,
  demoPassphrase,
  clock = () => new Date(),
} = {}) {
  const allowedOrigins = getAllowedOrigins(model);
  const isHostAllowed = createHostGuard(parseAllowedHosts(process.env.RETAILPULSE_ALLOWED_HOSTS));
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  }
  const repository = createAnalyticsRepository({ databasePath, model, profile, demoPassphrase });
  const accessService = createAccessService({
    access: repository.access,
    listStoreIds: repository.getStoreIds,
    clock,
  });
  const server = createServer((request, response) =>
    handleHttpRequest({
      request,
      response,
      services: { model, repository, accessService, allowedOrigins, isHostAllowed },
    }),
  );

  let closing = null;
  return {
    server,
    repository,
    profile: repository.getProfile(),
    /** Closing twice is harmless: the second call returns the first call's result. */
    close: () => {
      closing ??= new Promise((resolve, reject) => {
        server.close((error) => {
          repository.close();
          if (error) reject(error);
          else resolve();
        });
      });
      return closing;
    },
  };
}
