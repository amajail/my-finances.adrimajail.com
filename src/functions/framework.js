/**
 * Framework HTTP endpoints — the framework document (prose + ```json targets
 * block) is the single source for the analysis instructions AND the
 * allocation targets. Every write goes through SaveFramework.
 *
 *   GET  /api/framework                 active document + version stamp + inSync
 *   PUT  /api/framework                 body { content, changeNote?, dryRun? }
 *   GET  /api/framework/diff?from=&to=  unified diff between versions
 *
 * `authLevel: 'function'`, like every other operator endpoint.
 */

const { app } = require('@azure/functions');
const container = require('../application/di/container');
const { ok, mapError } = require('./_shared');

function truthy(v) {
  return v === true || v === 'true' || v === '1';
}

app.http('getFramework', {
  methods: ['GET'],
  authLevel: 'function',
  route: 'framework',
  handler: async (request, context) => {
    try {
      const includeContent = request.query.get('content') !== 'false';
      return ok(await container.getGetFramework().execute({ includeContent }));
    } catch (err) {
      return mapError(err, context);
    }
  },
});

app.http('saveFramework', {
  methods: ['PUT'],
  authLevel: 'function',
  route: 'framework',
  handler: async (request, context) => {
    try {
      const body = await request.json().catch(() => ({}));
      const result = await container.getSaveFramework().execute({
        content: body?.content,
        changeNote: body?.changeNote ?? null,
        dryRun: truthy(body?.dryRun) || truthy(request.query.get('dryRun')),
        _audit: { source: 'api' },
      });
      return ok(result);
    } catch (err) {
      return mapError(err, context);
    }
  },
});

app.http('diffFramework', {
  methods: ['GET'],
  authLevel: 'function',
  route: 'framework/diff',
  handler: async (request, context) => {
    try {
      return ok(await container.getDiffFrameworkVersions().execute({
        from: request.query.get('from') || null,
        to: request.query.get('to') || 'active',
      }));
    } catch (err) {
      return mapError(err, context);
    }
  },
});
