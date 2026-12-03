'use strict';

// Registered inside the candidate's existing synthetic scheduler suite.
module.exports = function register({
  schedulerTest, withRealParserProject, apiResponse, metadataTestHooks, callIpcRaw,
  connectAstra, astraUserId, storeInstance, roundTripFakeStore, learnPolicy,
  fileRequestsFor, workspaceEntryOf, storedRowOf, atLaterTime,
}) {
  const assert = require('./bounded-assert');

  async function pauseWithLinks(projectId, keys, scopeMode) {
    await callIpcRaw('projects:pause', projectId);
    const project = storeInstance.data.projects.find(item => item.id === projectId);
    project.figmaScopeMode = scopeMode;
    project.figmaTrackedFiles = keys.map(key => ({
      key,
      requestedPageId: scopeMode === 'current-page' ? '1:1' : null,
    }));
    project.figmaSession = null;
    roundTripFakeStore();
    metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(astraUserId));
  }

  for (const scope of ['entire-file', 'current-page']) {
    schedulerTest(`Astra R8: a noted open file gets only metadata on direct reconnect (${scope})`, async () => {
      await withRealParserProject('R8 noted open file', {
        respond(endpoint, { key }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
          if (endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
          return null;
        },
      }, async ({ key, projectId, requests }) => {
        await pauseWithLinks(projectId, [key], scope);
        try {
          await connectAstra();
          assert.equal(storedRowOf(projectId).versionCheckRefused, true);
          // The synthetic record represents a prior genuine Pro/high 429 whose wait ended.
          learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
          assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
          requests.length = 0;
          await connectAstra();
          const entry = await workspaceEntryOf(projectId);
          assert.deepEqual({
            requests: fileRequestsFor(requests, key),
            refusal: storedRowOf(projectId).versionCheckRefused,
            badge: entry.figmaScanNote,
          }, {
            requests: [`/v1/files/${key}/meta`],
            refusal: true,
            badge: 'version-not-checked',
          });
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    });
  }

  schedulerTest('Astra R8: a sibling 429 preserves a completed reconnect result', async () => {
    const sibling = 'R8SIBLING';
    let restored = false;
    await withRealParserProject('R8 partial reconnect', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (!restored && endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
        if (endpoint === `/v1/files/${sibling}/meta`) return apiResponse(429, {}, { 'Retry-After': '30' });
        return null;
      },
    }, async ({ key, projectId, requests }) => {
      await pauseWithLinks(projectId, [key, sibling], 'entire-file');
      try {
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        restored = true;
        requests.length = 0;
        await connectAstra();
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        assert.deepEqual(fileRequestsFor(requests, sibling), [`/v1/files/${sibling}/meta`]);
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
        assert.equal((await workspaceEntryOf(projectId)).figmaScanStatus, 'blocked');
        assert.equal(storedRowOf(projectId).versionCheckRefused, undefined, 'the first file answered 200');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Astra R8: paused Current Page note returns when its wait expires', async () => {
    let status = 404;
    await withRealParserProject('R8 paused expiry', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${key}/meta`) return apiResponse(status, {}, status === 429 ? { 'Retry-After': '30' } : {});
        return null;
      },
    }, async ({ key, projectId, requests }) => {
      await pauseWithLinks(projectId, [key], 'current-page');
      try {
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        status = 429;
        await connectAstra();
        assert.equal((await workspaceEntryOf(projectId)).figmaScanStatus, 'blocked');
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
        requests.length = 0;
        await atLaterTime(20 * 60_000, async () => {
          assert.equal(metadataTestHooks.getFigmaRateLimitRetryAt(projectId), 0);
          const entry = await workspaceEntryOf(projectId);
          assert.deepEqual(fileRequestsFor(requests, key), []);
          assert.equal(entry.figmaScanNote, 'version-not-checked');
          assert.equal(entry.figmaScanStatus, 'waiting');
        });
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });
};
