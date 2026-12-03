'use strict';

// The adapter in register-astra-cases.patch passes the candidate's existing
// scheduler fixtures. The probes use the same fake transport as its own tests.
module.exports = function registerAstraCases({
  schedulerTest, assert, withRealParserProject, apiResponse, metadataTestHooks,
  callIpcRaw, waitFor, atLaterTime, assertKeepsVersionNote, fileRequestsFor,
  workspaceStatusOf, storeInstance, roundTripFakeStore, REFUSED_VERSION_NOTE,
}) {
  const userId = 'synthetic-astra-r7';
  const connect = async () => {
    const result = await callIpcRaw('figma:connect', 'figd_synthetic_astra_r7');
    assert.equal(result.success, true);
    assert.ok(await waitFor(async () => (await callIpcRaw('figma:status')).linkChecksPending === 0));
  };

  for (const plan of ['unknown', 'pro']) {
    schedulerTest(`Astra R7 A1 (${plan}): after Retry-After expires a refused version stays unverified`, async () => {
      let status = 200;
      await withRealParserProject('Synthetic A1', {
        respond(endpoint, { key }) {
          if (endpoint === '/v1/me') return apiResponse(200, { id: userId });
          if (endpoint === `/v1/files/${key}/meta` && status === 429) {
            const headers = { 'Retry-After': '30' };
            if (plan === 'pro') {
              headers['X-Figma-Plan-Tier'] = 'pro';
              headers['X-Figma-Rate-Limit-Type'] = 'high';
            }
            return apiResponse(429, {}, headers);
          }
          if (status === 404 && endpoint.startsWith(`/v1/files/${key}`)) return apiResponse(404, {});
          return null;
        },
      }, async ({ projectId, activationToken, key, requests, scheduler }) => {
        metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(userId));
        try {
          await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'manual');
          assert.ok(await waitFor(async () => (await workspaceStatusOf(projectId)) === 'ready'));
          await callIpcRaw('projects:pause', projectId);
          status = 404;
          await connect();
          await assertKeepsVersionNote(projectId, 'paused after the refused connect check');
          await callIpcRaw('projects:start-watching', projectId);
          const active = metadataTestHooks.getActiveWatchingActivationToken(projectId);
          const poll = () => metadataTestHooks.runFigmaPollWithTrigger(projectId, active, 'timer');
          // Registration follows the first poll and its commit.
          assert.ok(await waitFor(() => scheduler.has(projectId)));
          await assertKeepsVersionNote(projectId, 'after Start Watching');
          requests.length = 0;
          status = 429;
          const limited = await poll();
          assert.ok(limited && metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now());
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
          assert.equal(metadataTestHooks.getFigmaTier1Mode(key), plan === 'pro' ? 'open' : 'unknown');
          status = 404;
          requests.length = 0;
          assert.equal((await poll()).rateLimited, true, 'the genuine wait holds');
          assert.deepEqual(requests, [], 'nothing was sent during the wait');
          await atLaterTime(20 * 60_000, poll);
          assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
          await assertKeepsVersionNote(projectId, 'still refused after the wait ended');
        } finally {
          await callIpcRaw('figma:disconnect');
        }
      });
    });
  }

  schedulerTest('Astra R7 A2: a later sibling refusal cannot discard a successful reconnect check', async () => {
    const sibling = 'ASTRAR7SECOND';
    let restored = false;
    await withRealParserProject('Synthetic A2', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: userId });
        if (endpoint === `/v1/files/${sibling}/meta` ||
            (!restored && endpoint === `/v1/files/${key}/meta`)) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      metadataTestHooks.adoptFigmaIdentity(metadataTestHooks.getFigmaQuotaKeyer().identity(userId));
      await callIpcRaw('projects:pause', projectId);
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [key, sibling].map(fileKey => ({ key: fileKey }));
      project.figmaSession = null;
      roundTripFakeStore();
      const row = fileKey => storeInstance.data.projects.find(item => item.id === projectId)
        .figmaSession.trackedFiles.find(item => item.key === fileKey);
      try {
        await connect();
        assert.equal(row(key).warning, REFUSED_VERSION_NOTE);
        restored = true;
        requests.length = 0;
        await connect();
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        assert.deepEqual(fileRequestsFor(requests, sibling), [`/v1/files/${sibling}/meta`]);
        assert.equal(row(sibling).warning, REFUSED_VERSION_NOTE);
        assert.notEqual(row(key).warning, REFUSED_VERSION_NOTE, 'the first file answered 200');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });
};
