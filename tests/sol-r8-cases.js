  schedulerTest('Sol R8 S1: reconnect checks an open noted Current Page file with metadata only', { timeout: 60000 }, async () => {
    let metaStatus = 404;
    await withRealParserProject('Sol R8 noted page reconnect', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (endpoint === `/v1/files/${key}/meta` && metaStatus === 404) return apiResponse(404, {});
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      await callIpcRaw('projects:pause', projectId);
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaScopeMode = 'current-page';
      project.figmaTrackedFiles = [{ key, requestedPageId: '1:1' }];
      project.figmaSession = null;
      roundTripFakeStore();
      try {
        await connectAstra();
        await assertKeepsVersionNote(projectId, 'the unknown file was refused');
        learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
        assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'open');
        requests.length = 0;
        await connectAstra();
        const row = storedRowOf(projectId);
        assert.deepEqual({
          requests: fileRequestsFor(requests, key),
          refusal: row.versionCheckRefused,
          warning: row.warning,
        }, {
          requests: [`/v1/files/${key}/meta`],
          refusal: true,
          warning: REFUSED_VERSION_NOTE,
        });
        metaStatus = 200;
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, undefined);
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

  schedulerTest('Sol R8 S2: a first-read sibling grants no Tier 1 fallback to a capped file', { timeout: 60000 }, async () => {
    const capped = 'SOLR8CAPPED';
    await withRealParserProject('Sol R8 mixed initial poll', {
      respond(endpoint) {
        if (endpoint === `/v1/files/${capped}/meta`) return apiResponse(403, {});
        if (endpoint === `/v1/files/${capped}?depth=1`) {
          return apiResponse(200, { name: 'Capped file', version: '7', lastModified: '2026-12-01T10:00:00Z' });
        }
        return null;
      },
    }, async ({ projectId, activationToken, key, requests }) => {
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [{ key }, { key: capped }];
      project.figmaSession = null;
      roundTripFakeStore();
      learnPolicy({ plans: { [capped]: 'starter' }, files: { [capped]: 6 } });
      assert.equal(metadataTestHooks.getFigmaTier1Mode(key), 'unknown');
      assert.equal(metadataTestHooks.getFigmaTier1Mode(capped), 'capped');
      await metadataTestHooks.runFigmaPollWithTrigger(projectId, activationToken, 'initial');
      assert.ok(fileRequestsFor(requests, key).includes(`/v1/files/${key}`), 'the eligible first read runs');
      assert.deepEqual(fileRequestsFor(requests, capped), [`/v1/files/${capped}/meta`]);
    });
  });

  schedulerTest('Sol R8 S3: an open timer metadata fallback leaves the Tier 1 reserve', { timeout: 60000 }, async () => {
    await withRealParserProject('Sol R8 fallback reserve', {
      respond(endpoint, { key }) {
        if (endpoint === `/v1/files/${key}/meta`) return apiResponse(403, {});
        return null;
      },
    }, async ({ projectId, activationToken, key, requests, scheduler }) => {
      learnPolicy({ seat: 'high', plans: { [key]: 'pro' } });
      const reserve = FIGMA_RATE_LIMITS.backgroundReserve[1];
      scheduler.charge(1, scheduler.capacity(1, 'pro') - reserve, 'pro');
      scheduler.register(projectId, activationToken);
      try {
        scheduler.fire();
        assert.ok(await waitFor(() =>
          requests.includes(`/v1/files/${key}/meta`) && scheduler.entry(projectId)?.running === false
        ), 'the scheduler admitted a metadata poll');
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
      } finally {
        scheduler.unregister(projectId);
      }
    });
  });

  schedulerTest('Sol R8 S4: a sibling 429 preserves the earlier reconnect 200 and the wait', { timeout: 60000 }, async () => {
    const sibling = 'SOLR8THROTTLED';
    let restored = false;
    await withRealParserProject('Sol R8 reconnect partial wait', {
      respond(endpoint, { key }) {
        if (endpoint === '/v1/me') return apiResponse(200, { id: astraUserId });
        if (!restored && endpoint === `/v1/files/${key}/meta`) return apiResponse(404, {});
        if (endpoint === `/v1/files/${sibling}/meta`) {
          return apiResponse(429, {}, { 'Retry-After': '120' });
        }
        return null;
      },
    }, async ({ projectId, key, requests }) => {
      await callIpcRaw('projects:pause', projectId);
      const project = storeInstance.data.projects.find(item => item.id === projectId);
      project.figmaTrackedFiles = [{ key }, { key: sibling }];
      project.figmaSession = null;
      roundTripFakeStore();
      try {
        await connectAstra();
        assert.equal(storedRowOf(projectId).versionCheckRefused, true);
        restored = true;
        requests.length = 0;
        await connectAstra();
        assert.deepEqual(fileRequestsFor(requests, key), [`/v1/files/${key}/meta`]);
        assert.deepEqual(fileRequestsFor(requests, sibling), [`/v1/files/${sibling}/meta`]);
        assert.ok(metadataTestHooks.getFigmaRateLimitRetryAt(projectId) > Date.now(), 'the wait is still in force');
        assert.equal(storedRowOf(projectId).versionCheckRefused, undefined, 'this file answered 200 before the wait');
      } finally {
        await callIpcRaw('figma:disconnect');
      }
    });
  });

