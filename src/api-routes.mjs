import { accessRefusals } from './access.service.mjs';
import { createRange } from './analytics.metrics.mjs';
import { isStoreInScope } from './analytics.query.mjs';
import { APP_VERSION } from './app-version.mjs';
import { createCsv, readBearerToken, readJsonBody, validateFilters } from './http-utils.mjs';
import { deleteSession, getMe, postSession } from './session-routes.mjs';

/**
 * Every route declares who may call it. `access`: 'public' needs nothing, 'session' needs a signed-in profile,
 * 'owner' needs a signed-in owner. `filters` routes also read the shared report filters. A new route is
 * unreachable until it is listed here, and the default for a listed route is a required session.
 */
function route(method, path, handler, options = {}) {
  const pattern = new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`);
  return { method, pattern, template: path, handler, access: 'session', filters: true, ...options };
}

const publicRoute = { access: 'public', filters: false };
const noFilters = { filters: false };

const routes = [
  route('GET', '/api/v1/health', getHealth, publicRoute),
  route('GET', '/api/v1/version', getVersion, publicRoute),
  route('POST', '/api/v1/session', postSession, publicRoute),
  route('DELETE', '/api/v1/session', deleteSession, noFilters),
  route('GET', '/api/v1/me', getMe, noFilters),
  route('GET', '/api/v1/dashboard', getDashboard),
  route('GET', '/api/v1/stores', getStores),
  route('GET', '/api/v1/stores/:storeId', getStore),
  route('GET', '/api/v1/products', getProducts),
  route('GET', '/api/v1/products/:productId', getProduct),
  route('GET', '/api/v1/alerts', getAlerts),
  route('PATCH', '/api/v1/alerts/:alertId', patchAlert, { access: 'owner' }),
  route('GET', '/api/v1/activity', getActivity),
  route('POST', '/api/v1/sales/ingest', postIngestion, { access: 'owner' }),
  route('GET', '/api/v1/reports/export', getExport),
];

function getHealth({ complete, model, accessService }) {
  complete(200, {
    data: {
      status: 'ok',
      service: 'retailpulse-api',
      storage: 'sqlite',
      application: model.app.name,
      profilesConfigured: accessService.hasProfiles(),
    },
  });
}

function getVersion({ complete }) {
  complete(200, { data: { service: 'retailpulse-api', version: APP_VERSION } });
}

function getDashboard({ complete, repository, filters }) {
  complete(200, { data: repository.getDashboard(filters) });
}

function getStores({ complete, repository, filters, ranges }) {
  complete(200, { data: repository.getStorePerformance(filters, ranges) });
}

function getStore({ complete, repository, filters, ranges, model, parameters, requestId }) {
  const storeId = decodeURIComponent(parameters[0]);
  const store = repository.getStore(storeId);
  if (!store || !isStoreInScope(filters.access, storeId)) {
    completeErrorWithId(complete, {
      requestId,
      status: 404,
      code: 'STORE_NOT_FOUND',
      message: model.copy.errors.notFound,
    });
    return;
  }
  const scopedFilters = { ...filters, storeId };
  const performance = repository.getStorePerformance(scopedFilters, ranges)[0];
  const dashboard = repository.getDashboard(scopedFilters);
  complete(200, {
    data: { ...store, ...performance, series: dashboard.series, categories: dashboard.categories },
  });
}

function getProducts({ complete, repository, filters, ranges, model, requestUrl, requestId }) {
  const sortBy = requestUrl.searchParams.get('sort') ?? 'revenue';
  const sortKeys = filters.access.stockVisible ? ['revenue', 'units', 'name', 'stock'] : ['revenue', 'units', 'name'];
  if (!sortKeys.includes(sortBy)) {
    completeErrorWithId(complete, {
      requestId,
      status: 400,
      code: 'INVALID_SORT',
      message: model.copy.errors.invalidRequest,
    });
    return;
  }
  const search = (requestUrl.searchParams.get('search') ?? '').trim().toLowerCase();
  const products = repository
    .getProducts(filters, ranges, sortBy)
    .filter((product) => `${product.name} ${product.sku} ${product.category}`.toLowerCase().includes(search));
  complete(200, { data: products });
}

function getProduct({ complete, repository, filters, ranges, model, parameters, requestId }) {
  const product = repository.getProduct(decodeURIComponent(parameters[0]), filters.access);
  if (!product) {
    completeErrorWithId(complete, {
      requestId,
      status: 404,
      code: 'PRODUCT_NOT_FOUND',
      message: model.copy.errors.notFound,
    });
    return;
  }
  const products = repository.getProducts({ ...filters, category: product.category }, ranges);
  const performance = products.find((item) => item.id === product.id);
  complete(200, { data: { ...product, ...performance } });
}

function getAlerts({ complete, repository, filters }) {
  complete(200, { data: repository.getAlerts(filters) });
}

async function patchAlert({ complete, repository, model, filters, request, parameters, requestId, principal }) {
  const alertId = decodeURIComponent(parameters[0]);
  const body = await readJsonBody(request, model.validation.maximumRequestBytes);
  if (!isValidAlertUpdate(body, model)) {
    completeErrorWithId(complete, {
      requestId,
      status: 400,
      code: 'INVALID_ALERT',
      message: model.copy.errors.invalidRequest,
    });
    return;
  }
  const { threshold, enabled } = body;
  if (!repository.updateAlert(alertId, { threshold, enabled }, buildAudit({ principal, repository, requestId }))) {
    completeErrorWithId(complete, {
      requestId,
      status: 404,
      code: 'ALERT_NOT_FOUND',
      message: model.copy.errors.notFound,
    });
    return;
  }
  complete(200, { data: repository.getAlerts(filters).find((item) => item.id === alertId) });
}

function isValidAlertUpdate(body, model) {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    typeof body.threshold === 'number' &&
    Number.isFinite(body.threshold) &&
    body.threshold >= model.validation.minimumAlertThreshold &&
    body.threshold <= model.validation.maximumAlertThreshold &&
    typeof body.enabled === 'boolean'
  );
}

function getActivity({ complete, repository, model, filters }) {
  complete(200, { data: repository.getActivity(model.validation.maximumActivityItems, filters.access) });
}

function postIngestion({ complete, repository, request, requestId, model, principal }) {
  const idempotencyKey = request.headers['idempotency-key'];
  if (!isValidIdempotencyKey(idempotencyKey)) {
    completeErrorWithId(complete, {
      requestId,
      status: 400,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: model.copy.errors.invalidRequest,
    });
    return;
  }
  if (repository.getProfile() !== 'demo') {
    completeErrorWithId(complete, {
      requestId,
      status: 409,
      code: 'SAMPLE_SALES_DISABLED',
      message: model.copy.errors.sampleSalesDisabled,
    });
    return;
  }
  const result = repository.ingestSales(idempotencyKey, buildAudit({ principal, repository, requestId }));
  complete(result.replayed ? 200 : 201, { data: result });
}

function isValidIdempotencyKey(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
}

function getExport({ completeCsv, repository, filters, ranges, model, principal, requestId }) {
  const dashboard = repository.getDashboard(filters);
  const csv = createCsv(model, dashboard.stores, repository.getProducts(filters, ranges), dashboard.source);
  const scope = filters.storeId ? [filters.storeId] : (principal.scope.storeIds ?? repository.getStoreIds());
  repository.recordExport({
    audit: { subjectId: principal.subjectId, scope, requestId },
    reportingCutoff: dashboard.source.cutoffAt,
  });
  completeCsv(200, csv, model.app.exportFilename);
}

/** Who did it and which locations it covered; an owner's scope is every location. */
function buildAudit({ principal, repository, requestId }) {
  return {
    subjectId: principal.subjectId,
    scope: principal.scope.storeIds ?? repository.getStoreIds(),
    requestId,
  };
}

function completeErrorWithId(complete, { requestId, status, code, message }) {
  complete(status, { error: { code, message, requestId } });
}

function authorize({ route, principal }) {
  if (route.access === 'owner' && principal.role !== 'owner') throw accessRefusals.forbidden();
  const hasNoLocations = principal.scope.storeIds !== null && principal.scope.storeIds.length === 0;
  if (route.filters && hasNoLocations) throw accessRefusals.forbidden();
}

function readFilters({ requestUrl, model, repository, principal, context }) {
  const parsedFilters = validateFilters(requestUrl, model, { repository, scope: principal.scope });
  if (parsedFilters.error) {
    completeErrorWithId(context.complete, {
      requestId: context.requestId,
      status: parsedFilters.error.status,
      code: parsedFilters.error.body.error.code,
      message: parsedFilters.error.body.error.message,
    });
    return null;
  }
  return parsedFilters.filters;
}

export async function handleApiRequest({ request, context, model, repository, accessService }) {
  const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
  const matched = routes.find(
    (candidate) => candidate.method === request.method && candidate.pattern.test(requestUrl.pathname),
  );
  if (!matched) {
    completeErrorWithId(context.complete, {
      requestId: context.requestId,
      status: 404,
      code: 'NOT_FOUND',
      message: model.copy.errors.notFound,
    });
    return;
  }

  context.routeTemplate = matched.template;
  let principal = null;
  if (matched.access !== 'public') {
    principal = accessService.authenticate(readBearerToken(request.headers.authorization));
    context.setSubject(principal.subjectId);
    authorize({ route: matched, principal });
  }
  let filters = null;
  let ranges = null;
  if (matched.filters) {
    filters = readFilters({ requestUrl, model, repository, principal, context });
    if (filters === null) return;
    ranges = createReportRanges(filters.days);
  }

  await matched.handler({
    ...context,
    request,
    model,
    repository,
    accessService,
    principal,
    requestUrl,
    filters,
    ranges,
    parameters: matched.pattern.exec(requestUrl.pathname)?.slice(1) ?? [],
  });
}

function createReportRanges(days) {
  const current = createRange(days, new Date());
  const previous = createRange(days, new Date(Date.now() - days * 24 * 60 * 60 * 1000));
  return { current, previous };
}
