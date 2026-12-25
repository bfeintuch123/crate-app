'use strict';

// main.js asks "is this operation still current?" before and after almost every
// file read. On the SQLite store, which the app uses, that question is answered
// by getProjectStatusById from memory. A fake store without it sends every check
// down the fallback, which reads (and, where the test copies on read, clones)
// every stored project. This gives a fake store the same lookup, with the same
// answers as parsers/sqlite-store.js: undefined for a project that is not
// stored, null for one without a text status, otherwise the stored status.
function projectStatusLookup(readProjects) {
  return projectId => {
    if (typeof projectId !== 'string' || !projectId) return undefined;
    const projects = readProjects();
    const project = Array.isArray(projects) ? projects.find(item => item && item.id === projectId) : undefined;
    if (!project) return undefined;
    return typeof project.status === 'string' ? project.status : null;
  };
}

module.exports = { projectStatusLookup };
