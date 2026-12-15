'use strict';
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXMLPath(value) {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, entity => {
    const name = entity.slice(1, -1);
    if (Object.prototype.hasOwnProperty.call(ENTITIES, name)) return ENTITIES[name];
    if (name[0] !== '#') return entity;
    const point = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(point) && point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : entity;
  });
}

// Reads a local file URI as an absolute path. Pure string handling: no
// filesystem access. The input must already be XML-entity-decoded.
//
// Accepts file:/abs, file:///abs and file://localhost/abs (scheme and
// localhost case-insensitive). Any other host, a relative form, extra leading
// slashes or a bare root returns null. The path is percent-decoded; text that
// does not decode is kept as written, as both link readers did before.
function fileUriToPath(value) {
  if (typeof value !== 'string' || value.slice(0, 5).toLowerCase() !== 'file:') return null;
  let rest = value.slice(5);
  if (rest.startsWith('//')) {
    const pathStart = rest.indexOf('/', 2);
    if (pathStart === -1) return null;
    const host = rest.slice(2, pathStart);
    if (host !== '' && host.toLowerCase() !== 'localhost') return null;
    rest = rest.slice(pathStart);
  }
  // Decoding never turns a relative form into an absolute one (file:%2FUsers).
  if (rest[0] !== '/') return null;
  let decoded = rest;
  try { decoded = decodeURIComponent(rest); } catch (_) {
    // A literal stray percent must not mask a forbidden escape elsewhere.
    if (/^\/%2f|%(?:[01][\da-f]|7f)/i.test(rest)) return null;
  }
  if (decoded.length < 2 || decoded[0] !== '/' || decoded[1] === '/') return null;
  if (/[\x00-\x1f\x7f]/.test(decoded)) return null;
  return decoded;
}

// Normalizes a Photoshop linked-file fullPath descriptor value into an absolute
// POSIX path. Pure string handling: no filesystem access.
//
// Native Adobe Photoshop CC writes macOS external links (`lnkE` / `liFE`) with
// NUL-terminated UTF-16BE strings like `file:////Users/name/My Folder/a.jpg`
// (four slashes and literal spaces), and may also emit `file:///...`,
// `file://localhost/...`, `file:/...`, or plain `/Users/...`.
// Rejects remote host authorities (e.g. `file://server/share`) and control chars.
function normalizePsdExternalPath(value) {
  if (typeof value !== 'string') return '';
  // Strip only trailing NUL padding written by Photoshop's UTF-16BE descriptors.
  // Never trim whitespace or invisible characters (e.g. trailing spaces or U+200B),
  // which are valid literal macOS filename characters.
  const trimmed = value.replace(/\0+$/u, '');
  if (!trimmed || /[\x00-\x1f]/u.test(trimmed)) return '';
  if (trimmed.slice(0, 5).toLowerCase() === 'file:') {
    let rest = trimmed.slice(5);
    let hasEmptyAuthority = false;
    if (rest.startsWith('//')) {
      const pathStart = rest.indexOf('/', 2);
      if (pathStart === -1) return '';
      const host = rest.slice(2, pathStart);
      if (host !== '' && host.toLowerCase() !== 'localhost') return '';
      hasEmptyAuthority = host === '';
      rest = rest.slice(pathStart);
    }
    if (!rest.startsWith('/')) return '';
    // Native macOS Photoshop CC emits four-slash `file:////Users/...` (empty
    // authority + double leading slash). Collapse only that exact form before
    // percent-decoding so `file:/%2F...` and `file://///...` stay rejected.
    if (hasEmptyAuthority && rest.startsWith('//') && !rest.startsWith('///')) {
      rest = rest.slice(1);
    }
    let decoded = rest;
    try { decoded = decodeURIComponent(rest); } catch (_) {}
    if (decoded.length < 2 || decoded[0] !== '/' || decoded[1] === '/' || /[\x00-\x1f]/u.test(decoded)) {
      return '';
    }
    return decoded;
  }
  return trimmed.startsWith('/') && trimmed[1] !== '/' && trimmed.length > 1 ? trimmed : '';
}

module.exports = { decodeXMLPath, fileUriToPath, normalizePsdExternalPath };
