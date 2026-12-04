'use strict';

function createAutomaticPackageReviewCaller(callIpcRaw) {
  const reviewsByProject = new Map();
  return async function callIpc(channel, ...args) {
    // PR #385 (D-11): a UI-capable Existing Assets choice carries the key of
    // the batch shown.  A test's two-argument call fetches it the way the
    // renderer does, from the asset workspace (fixture only).
    if (channel === 'projects:set-existing-assets-decision' && args.length === 2) {
      const workspace = await callIpcRaw('projects:get-asset-workspace', args[0]);
      const key = workspace && workspace.existingAssetsDecision ? workspace.existingAssetsDecision.key : undefined;
      return key === undefined ? callIpcRaw(channel, ...args) : callIpcRaw(channel, ...args, key);
    }
    if (channel !== 'projects:package' || args.length >= 3) return callIpcRaw(channel, ...args);

    const projectId = args[0];
    let reviewPromise = reviewsByProject.get(projectId);
    if (!reviewPromise) {
      reviewPromise = Promise.resolve(callIpcRaw('projects:prepare-package-review', projectId));
      reviewsByProject.set(projectId, reviewPromise);
    }
    try {
      const review = await reviewPromise;
      if (!review || review.error || !review.token) return review;
      const result = await callIpcRaw(channel, ...args, review.token);
      if (
        result?.error === 'package_review_changed' &&
        result.reason === 'package_destination_changed' &&
        result.review?.token
      ) {
        return callIpcRaw(channel, ...args, result.review.token);
      }
      return result;
    } finally {
      if (reviewsByProject.get(projectId) === reviewPromise) reviewsByProject.delete(projectId);
    }
  };
}

module.exports = { createAutomaticPackageReviewCaller };
