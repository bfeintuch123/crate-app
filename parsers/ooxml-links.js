'use strict';

// Bounded OPC ZIP/relationship handling. Never fetches a URI or writes sources.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { TextDecoder } = require('node:util');
const { isParserAdmissionError } = require('./admission-budgets');
const MAX_ARCHIVE = 256 * 1024 * 1024;
const MAX_XML = 4 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const decoder = new TextDecoder('utf-8', { fatal: true });
function invalid(reason = 'invalid_archive') { return Object.assign(new Error(reason), { code: 'package_relationship_invalid' }); }
function crc32(data) { return zlib.crc32(data) >>> 0; }
// PowerPoint writes a p14:media relationship beside the ordinary video/audio
// one for the same linked file. Hyperlinks are navigation, not assets.
const P14_MEDIA_TYPE = 'http://schemas.microsoft.com/office/2007/relationships/media';
function isLinkedAssetType(type) { return type === P14_MEDIA_TYPE || /\/(?:image|audio|video|oleObject|package|externalLinkPath)$/u.test(type); }
// OPC part names are equivalent when they differ only in ASCII case.
function isRelationshipPart(name) { return /\.rels$/iu.test(name); }
function isSignaturePart(name) { return /^_xmlsignatures\//iu.test(name); }
function isUnsafeEntryName(name) { return !name || name.includes('\\') || name.startsWith('/') || name.split('/').some(s => s === '..' || s === '.') || /[\x00-\x1f]/u.test(name); }
function readArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_ARCHIVE || buffer.length < 22) throw invalid();
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { end = i; break; }
  }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6)) throw invalid();
  const count = buffer.readUInt16LE(end + 10), offset = buffer.readUInt32LE(end + 16), size = buffer.readUInt32LE(end + 12);
  if (count !== buffer.readUInt16LE(end + 8) || count > MAX_ENTRIES || offset + size !== end) throw invalid();
  const entries = [], names = new Set(), ranges = []; let cursor = offset, total = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50) throw invalid();
    const flags = buffer.readUInt16LE(cursor + 8), method = buffer.readUInt16LE(cursor + 10), compressedSize = buffer.readUInt32LE(cursor + 20), uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28), extraLength = buffer.readUInt16LE(cursor + 30), commentLength = buffer.readUInt16LE(cursor + 32), localOffset = buffer.readUInt32LE(cursor + 42);
    const centralEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (centralEnd > end || flags & 1 || ![0, 8].includes(method) || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff || buffer.readUInt16LE(cursor + 34)) throw invalid();
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLength), name = decoder.decode(nameBytes);
    if (isUnsafeEntryName(name) || names.has(name)) throw invalid();
    names.add(name); total += uncompressedSize;
    if (total > MAX_ARCHIVE || localOffset + 30 > offset || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw invalid();
    const localNameLength = buffer.readUInt16LE(localOffset + 26), localExtraLength = buffer.readUInt16LE(localOffset + 28), dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > offset || buffer.readUInt16LE(localOffset + 6) !== flags || buffer.readUInt16LE(localOffset + 8) !== method || !nameBytes.equals(buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength))) throw invalid();
    ranges.push([localOffset, dataStart + compressedSize]);
    entries.push({ name, flags, method, compressedSize, uncompressedSize, crc: buffer.readUInt32LE(cursor + 16), nameBytes, central: buffer.subarray(cursor, centralEnd), local: buffer.subarray(localOffset, dataStart), data: buffer.subarray(dataStart, dataStart + compressedSize) });
    cursor = centralEnd;
  }
  if (cursor !== end) throw invalid();
  ranges.sort((a,b) => a[0]-b[0]);
  if (ranges.some((range,i) => i && range[0] < ranges[i-1][1])) throw invalid();
  return entries;
}
function inflate(entry) {
  if (entry.uncompressedSize > MAX_XML) throw invalid('relationship_part_too_large');
  const data = entry.method === 0 ? entry.data : zlib.inflateRawSync(entry.data, { maxOutputLength: MAX_XML });
  if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc) throw invalid();
  return data;
}
function xmlValue(value) {
  return value.replace(/&([^;]+);/gu, (_, entity) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(named, entity)) return named[entity];
    const match = entity.match(/^#(x[\da-f]+|\d+)$/iu);
    if (!match) throw invalid('invalid_xml_entity');
    const point = match[1][0].toLowerCase() === 'x' ? parseInt(match[1].slice(1), 16) : Number(match[1]);
    if (!Number.isInteger(point) || point < 32 || point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) throw invalid('invalid_xml_entity');
    return String.fromCodePoint(point);
  });
}
function relationshipParts(xml) {
  if (xml.length > MAX_XML || /<!DOCTYPE|<!ENTITY|<!\[CDATA\[/iu.test(xml)) throw invalid('unsafe_relationship_xml');
  const records = [], ids = new Set(), stack = []; let cursor = 0, namespace = null, rootSeen = false;
  const tokens = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?[A-Za-z_][\w.:-]*(?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>/gu;
  for (const token of xml.matchAll(tokens)) {
    if (xml.slice(cursor, token.index).trim()) throw invalid('invalid_relationship_xml');
    cursor = token.index + token[0].length;
    if (token[0].startsWith('<!--') || token[0].startsWith('<?')) continue;
    const raw = token[0], closing = raw.startsWith('</'), name = raw.match(/^<\/?([^\s/>]+)/u)[1], local = name.split(':').pop();
    if (closing) { if (stack.pop() !== name || !/\S/u.test(name)) throw invalid(); continue; }
    const attrs = new Map(), attrPattern = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(["'])([^]*?)\2/gu;
    for (const a of raw.matchAll(attrPattern)) {
      if (attrs.has(a[1]) || /&(?!amp;|lt;|gt;|quot;|apos;|#(?:x[\da-f]+|\d+);)/iu.test(a[3])) throw invalid();
      const start = token.index + a.index + a[0].indexOf(a[2]) + 1;
      attrs.set(a[1], { value: xmlValue(a[3]), start, end: start + a[3].length });
    }
    if (!stack.length) {
      if (rootSeen || local !== 'Relationships') throw invalid(); rootSeen = true;
      const prefix = name.includes(':') ? name.split(':')[0] : '';
      namespace = attrs.get(prefix ? 'xmlns:' + prefix : 'xmlns')?.value;
      if (namespace !== REL_NS) throw invalid('invalid_relationship_namespace');
    } else {
      if (stack.length !== 1 || local !== 'Relationship') throw invalid();
      const rootPrefix = stack[0].includes(':') ? stack[0].split(':')[0] : '';
      if (name !== (rootPrefix ? rootPrefix + ':' : '') + 'Relationship') throw invalid();
      if ([...attrs.keys()].some(key => key === 'xmlns' || key.startsWith('xmlns:'))) throw invalid('relationship_namespace_override');
      const id = attrs.get('Id')?.value, type = attrs.get('Type')?.value, target = attrs.get('Target');
      if (!id || ids.has(id) || !type || !target) throw invalid(); ids.add(id);
      if (attrs.has('TargetMode') && !['Internal', 'External'].includes(attrs.get('TargetMode').value)) throw invalid('invalid_target_mode');
      if (attrs.get('TargetMode')?.value === 'External' && isLinkedAssetType(type)) records.push({ id, type, ...target });
    }
    if (!raw.endsWith('/>')) stack.push(name);
  }
  if (!rootSeen || stack.length || xml.slice(cursor).trim()) throw invalid('invalid_relationship_xml');
  return records;
}
function resolveLocalTarget(documentPath, target) {
  if (typeof target !== 'string' || target.length > 16384 || /[\x00-\x1f\\]/u.test(target) || /[?#]/u.test(target)) throw invalid('unsupported_external_target');
  let local;
  if (/^file:/iu.test(target)) {
    // Native PowerPoint emits file:////Users/...; tolerate extra local slashes,
    // but never turn a network authority into a local path.
    const match = target.match(/^file:\/\/(?:localhost(?=\/))?(\/.*)$/iu);
    if (!match) throw invalid('unsupported_file_authority');
    local = decodeURIComponent(match[1]);
    local = '/' + local.replace(/^\/+/, '');
  } else {
    if (/^[a-z][\w+.-]*:/iu.test(target) || target.startsWith('//')) throw invalid('unsupported_external_protocol');
    local = decodeURIComponent(target);
    local = path.resolve(path.dirname(documentPath), local);
  }
  if (!local || /[\x00-\x1f]/u.test(local) || !path.isAbsolute(local)) throw invalid('invalid_external_path');
  return path.normalize(local);
}
function linksInPart(part, xml, documentPath, skipRemoteHttp = false, onSkippedRemote = null) {
  const links = [];
  for (const rel of relationshipParts(xml)) {
    if (skipRemoteHttp && /^https?:\/\//iu.test(rel.value)) { onSkippedRemote?.(rel.value); continue; }
    links.push({ part, id: rel.id, type: rel.type, target: rel.value, resolvedPath: resolveLocalTarget(documentPath, rel.value), start: rel.start, end: rel.end });
  }
  return links;
}
function inspectLinksUnchecked(buffer, documentPath) {
  const entries = readArchive(buffer), links = [];
  for (const entry of entries) {
    if (!isRelationshipPart(entry.name)) continue;
    links.push(...linksInPart(entry.name, decoder.decode(inflate(entry)), documentPath));
  }
  return links;
}
function inspectLinks(buffer, documentPath) {
  try { return inspectLinksUnchecked(buffer, documentPath); }
  catch (error) { if (error?.code === 'package_relationship_invalid') throw error; throw invalid('invalid_relationship_archive'); }
}
function escapeXml(value) { return value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll("'",'&apos;').replaceAll('<','&lt;').replaceAll('>','&gt;'); }
// Replaces every link target of one relationship part, last offset first.
function rewritePartTargets(xml, links, replacements) {
  for (const link of [...links].sort((a,b)=>b.start-a.start)) {
    const replacement = replacements[link.resolvedPath];
    if (typeof replacement !== 'string' || !replacement || /^[a-z][\w+.-]*:/iu.test(replacement) || replacement.startsWith('/')) throw invalid('external_dependency_not_packaged');
    xml = xml.slice(0,link.start) + escapeXml(replacement) + xml.slice(link.end);
  }
  return xml;
}
function rewriteLinksBasic(buffer, documentPath, replacements) {
  const entries = readArchive(buffer), links = inspectLinks(buffer, documentPath);
  if (!links.length) return buffer;
  if (entries.some(e => isSignaturePart(e.name))) throw invalid('signed_document_requires_native_relink');
  const locals = [], centrals = []; let offset = 0;
  for (const entry of entries) {
    let data = entry.data, size = entry.uncompressedSize, crc = entry.crc;
    const changes = links.filter(link => link.part === entry.name);
    if (changes.length) {
      const uncompressed = Buffer.from(rewritePartTargets(decoder.decode(inflate(entry)), changes, replacements)); size = uncompressed.length; crc = crc32(uncompressed);
      data = entry.method === 0 ? uncompressed : zlib.deflateRawSync(uncompressed);
    }
    const local = Buffer.from(entry.local), central = Buffer.from(entry.central);
    local.writeUInt16LE(entry.flags & ~8,6);local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(size,22);
    central.writeUInt16LE(entry.flags & ~8,8);central.writeUInt32LE(crc,16);central.writeUInt32LE(data.length,20);central.writeUInt32LE(size,24);central.writeUInt32LE(offset,42);
    locals.push(local,data);centrals.push(central);offset += local.length+data.length;
  }
  const central = Buffer.concat(centrals), end = Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);
  const result = Buffer.concat([...locals,central,end]);if(result.length>MAX_ARCHIVE)throw invalid('archive_too_large');return result;
}


const crypto = require('node:crypto');
const DRAWING_NAMESPACES = new Set(['http://schemas.openxmlformats.org/drawingml/2006/main', 'http://purl.oclc.org/ooxml/drawingml/main']);
const OFFICE_REL_NAMESPACES = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships']);
const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
// Namespace-aware bounded XML tokenization. Source offsets allow additive edits;
// existing slide XML, attributes, links and embedded relationships are preserved.
function partXml(xml) {
  if (Buffer.byteLength(xml) > MAX_XML || /<!DOCTYPE|<!ENTITY|<!\[CDATA\[/iu.test(xml)) throw invalid('unsafe_picture_xml');
  const tokens = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?[A-Za-z_][\w.:-]*(?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>/gu;
  const stack = [], nodes = []; let cursor = 0, root = null, rootClose = null;
  for (const token of xml.matchAll(tokens)) {
    const between = xml.slice(cursor,token.index);
    if (between.includes('<') || (!stack.length && between.trim())) throw invalid('invalid_picture_xml');
    cursor = token.index + token[0].length;
    if (token[0].startsWith('<!--') || token[0].startsWith('<?')) continue;
    const raw = token[0], closing = raw.startsWith('</'), name = raw.match(/^<\/?([^\s/>]+)/u)[1];
    if (closing) { const previous = stack.pop(); if (!previous || previous.name !== name) throw invalid('invalid_picture_xml'); if (!stack.length) rootClose=token.index; continue; }
    const rawAttrs=new Map(), attrs=[];
    for (const a of raw.matchAll(/\s+([A-Za-z_][\w.:-]*)\s*=\s*(["'])([^]*?)\2/gu)) {
      if (rawAttrs.has(a[1]) || /&(?!amp;|lt;|gt;|quot;|apos;|#(?:x[\da-f]+|\d+);)/iu.test(a[3])) throw invalid('invalid_picture_attribute');
      rawAttrs.set(a[1],xmlValue(a[3]));
    }
    const namespaces=new Map(stack.length?stack[stack.length-1].namespaces:[]);
    for(const [key,value]of rawAttrs)if(key==='xmlns')namespaces.set('',value);else if(key.startsWith('xmlns:'))namespaces.set(key.slice(6),value);
    const split = key => { const parts=key.split(':'); if(parts.length>2)throw invalid('invalid_picture_namespace'); return parts.length===2?parts:['',key]; };
    const [prefix,local]=split(name),uri=namespaces.get(prefix)||'';
    if(prefix&&!uri)throw invalid('invalid_picture_namespace');
    const expanded=new Set();
    for(const [key,value]of rawAttrs){if(key==='xmlns'||key.startsWith('xmlns:'))continue;const[p,l]=split(key),u=p?(namespaces.get(p)||''):'';if(p&&!u)throw invalid('invalid_picture_namespace');const identity=u+'\0'+l;if(expanded.has(identity))throw invalid('duplicate_picture_attribute');expanded.add(identity);attrs.push({name:key,prefix:p,local:l,uri:u,value});}
    const node={name,local,uri,attrs,namespaces,start:token.index,end:cursor,selfClosing:raw.endsWith('/>')};
    if(!stack.length){if(root)throw invalid('invalid_picture_xml');root=node;}
    nodes.push(node);if(!node.selfClosing)stack.push(node);else if(node===root)rootClose=node.start;
  }
  if(!root||stack.length||xml.slice(cursor).trim())throw invalid('invalid_picture_xml');
  return {nodes,root,rootClose};
}
function pictureType(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ARCHIVE) throw invalid('portable_picture_bytes_unavailable');
  if (bytes.length >= 8 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return {extension:'png',mime:'image/png'};
  if(bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return{extension:'jpg',mime:'image/jpeg'};
  if(bytes.subarray(0,6).toString()==='GIF87a'||bytes.subarray(0,6).toString()==='GIF89a')return{extension:'gif',mime:'image/gif'};
  if(bytes.length>=4&&(bytes.subarray(0,4).equals(Buffer.from([73,73,42,0]))||bytes.subarray(0,4).equals(Buffer.from([77,77,0,42]))))return{extension:'tiff',mime:'image/tiff'};
  if(bytes.length>=2&&bytes.subarray(0,2).toString()==='BM')return{extension:'bmp',mime:'image/bmp'};
  if(bytes.length>=12&&bytes.toString('latin1',0,4)==='RIFF'&&bytes.toString('latin1',8,12)==='WEBP')return{extension:'webp',mime:'image/webp'};
  if(isHeic(bytes))return{extension:'heic',mime:'image/heic'};
  if(isSvg(bytes))return{extension:'svg',mime:'image/svg+xml'};
  throw invalid('unsupported_portable_picture_format');
}
const HEIC_BRANDS = new Set(['heic','heix','heim','heis','hevc','hevx','hevm','hevs']);
// ISO-BMFF 'ftyp' box: major brand, minor version, compatible brands. The
// generic HEIF brand mif1/msf1 counts only when an HEVC brand is also listed,
// so AVIF is not mistaken for HEIC.
function isHeic(bytes) {
  if (bytes.length < 16 || bytes.toString('latin1',4,8) !== 'ftyp') return false;
  const end = Math.min(bytes.readUInt32BE(0), bytes.length, 256), major = bytes.toString('latin1',8,12);
  if (HEIC_BRANDS.has(major)) return true;
  if (major !== 'mif1' && major !== 'msf1') return false;
  for (let i = 16; i + 4 <= end; i += 4) if (HEIC_BRANDS.has(bytes.toString('latin1',i,i+4))) return true;
  return false;
}
// True when the first element, after any XML declaration, comments and DOCTYPE
// in the first 64 KB, is <svg>.
function isSvg(bytes) {
  const text = bytes.toString('utf8', 0, 65536);
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    while (at < text.length && /\s/u.test(text[at])) at++;
    let end;
    if (text.startsWith('<?', at)) end = text.indexOf('?>', at) + 2;
    else if (text.startsWith('<!--', at)) end = text.indexOf('-->', at + 4) + 3;
    else if (/^<!DOCTYPE\s/iu.test(text.slice(at, at + 10))) {
      const close = text.indexOf('>', at), subset = text.indexOf('[', at);
      if (subset >= 0 && subset < close) { const last = text.indexOf(']', subset); end = last < 0 ? 0 : text.indexOf('>', last) + 1; }
      else end = close + 1;
    } else return /^<(?:[A-Za-z_][\w.-]{0,63}:)?svg[\s/>]/u.test(text.slice(at, at + 80));
    if (end <= at) return false;
    at = end;
  }
}
function rebuildArchive(entries, updates, additions) {
  if(entries.length+additions.length>MAX_ENTRIES)throw invalid('archive_too_many_entries');
  const locals=[],centrals=[];let offset=0,total=0;
  for(const entry of [...entries,...additions]){
    const bytes=updates.get(entry.name);let data=entry.data,size=entry.uncompressedSize,crc=entry.crc;
    if(bytes){size=bytes.length;crc=crc32(bytes);data=entry.method===0?bytes:zlib.deflateRawSync(bytes);}
    if(bytes && /\.(?:xml|rels)$/iu.test(entry.name) && size>MAX_XML)throw invalid('picture_part_too_large');
    total+=size;if(total>MAX_ARCHIVE)throw invalid('archive_too_large');
    const local=Buffer.from(entry.local),central=Buffer.from(entry.central);
    local.writeUInt16LE(entry.flags&~8,6);local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(size,22);
    central.writeUInt16LE(entry.flags&~8,8);central.writeUInt32LE(crc,16);central.writeUInt32LE(data.length,20);central.writeUInt32LE(size,24);central.writeUInt32LE(offset,42);
    locals.push(local,data);centrals.push(central);offset+=local.length+data.length;
  }
  const central=Buffer.concat(centrals),end=Buffer.alloc(22),count=entries.length+additions.length;end.writeUInt32LE(0x06054b50);end.writeUInt16LE(count,8);end.writeUInt16LE(count,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);
  const result=Buffer.concat([...locals,central,end]);if(result.length>MAX_ARCHIVE)throw invalid('archive_too_large');return result;
}
function newArchiveEntry(name) {
  const nameBytes=Buffer.from(name),local=Buffer.alloc(30+nameBytes.length),central=Buffer.alloc(46+nameBytes.length);
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(0x800,6);nameBytes.copy(local,30);local.writeUInt16LE(nameBytes.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(0x800,8);central.writeUInt16LE(nameBytes.length,28);nameBytes.copy(central,46);
  return{name,flags:0x800,method:0,uncompressedSize:0,crc:0,data:Buffer.alloc(0),local,central};
}
// Looks a part up by exact name, else by its one case-insensitive equivalent.
function partFinder(entries) {
  const exact = new Map(), folded = new Map();
  for (const entry of entries) { const key = entry.name.toLowerCase(); exact.set(entry.name, entry); folded.set(key, folded.has(key) ? null : entry); }
  return name => exact.get(name) || folded.get(name.toLowerCase()) || null;
}
// Counted per planned edit, on top of its text, and per added picture, on top
// of its name in both ZIP headers and in the plan.
const PLANNED_EDIT_OVERHEAD = 64;
const PLANNED_PICTURE_OVERHEAD = 1024;
// Inserts each edit's text; `edits` is ordered last offset first. Walks them
// backwards and joins once, so the cost does not grow with edits times XML size.
// Of two edits at one offset, the later one in `edits` comes out first.
function applyOwnerEdits(xml, edits) {
  const parts = []; let cursor = 0;
  for (let i = edits.length - 1; i >= 0; i--) {
    const { offset, value } = edits[i];
    parts.push(xml.slice(cursor, offset), value); cursor = offset;
  }
  parts.push(xml.slice(cursor));
  return parts.join('');
}
// Plans the additive picture edits without doing any I/O: yields each entry
// whose XML it needs and receives the text, so the buffered and the streaming
// rewrite share one implementation. Returns null when nothing is added.
// Owner parts (slides) are returned as edits, not as rewritten XML, so a plan
// does not hold every changed slide. `admit` is told the size of whatever the
// plan keeps, before it is kept, and may throw; for the content types part,
// which grows with every picture, it is also told the size of the whole part.
function* planPictureCopies(links, find, pictureData, admit = () => {}) {
  for (const link of links) {
    if (![...OFFICE_REL_NAMESPACES].some(uri => link.type === uri + '/image')) throw invalid('unsupported_picture_relationship_type');
  }
  const updates=new Map(),ownerEdits=new Map(),additions=[],mediaByDigest=new Map(),contentOverrides=[];
  const locate=name=>{const entry=find(name);if(!entry)throw invalid('picture_part_missing');return entry;};
  for(const part of new Set(links.map(link=>link.part))){
    const match=part.match(/^(.*\/)??_rels\/([^/]+)\.rels$/iu);if(!match)throw invalid('unsupported_picture_relationship_part');
    const ownerEntry=locate((match[1]||'')+match[2]),owner=ownerEntry.name;let xml=yield ownerEntry,rels=yield locate(part);const parsed=partXml(xml),relationships=partXml(rels);
    if(relationships.root.uri!==REL_NS||relationships.root.local!=='Relationships')throw invalid('invalid_relationship_namespace');
    const ids=new Set(relationships.nodes.filter(n=>n.local==='Relationship').map(n=>n.attrs.find(a=>a.name==='Id')?.value));
    const edits=[],newRels=[];
    for(const link of links.filter(l=>l.part===part)){
      const blips=parsed.nodes.filter(n=>DRAWING_NAMESPACES.has(n.uri)&&n.local==='blip'&&n.attrs.some(a=>OFFICE_REL_NAMESPACES.has(a.uri)&&a.local==='link'&&a.value===link.id));
      if(!blips.length)throw invalid('unsupported_picture_reference');
      for (const node of blips) {
        const embed = node.attrs.find(a => OFFICE_REL_NAMESPACES.has(a.uri) && a.local === 'embed');
        if (!embed) continue;
        const rel = relationships.nodes.find(n => n.uri === REL_NS && n.local === 'Relationship' && n.attrs.some(a => a.name === 'Id' && a.value === embed.value));
        const attribute = name => rel?.attrs.find(a => a.name === name)?.value;
        const target = attribute('Target');
        if (!rel || ![...OFFICE_REL_NAMESPACES].some(uri => attribute('Type') === uri + '/image') ||
            ![undefined, 'Internal'].includes(attribute('TargetMode')) || !target || /[?#\\\x00-\x1f]/u.test(target) ||
            /^[a-z][\w+.-]*:/iu.test(target) || target.startsWith('//')) throw invalid('invalid_existing_picture_embed');
        const decoded = decodeURIComponent(target);
        if (/[\\\x00-\x1f]/u.test(decoded)) throw invalid('invalid_existing_picture_embed');
        const name = path.posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(owner), decoded));
        const entry = find(name);
        if (name.startsWith('../') || !entry || entry.name.endsWith('/') || !entry.uncompressedSize) throw invalid('invalid_existing_picture_embed');
      }
      const needs=blips.filter(n=>!n.attrs.some(a=>OFFICE_REL_NAMESPACES.has(a.uri)&&a.local==='embed'));
      if(!needs.length)continue; // Preserve existing embedded representation exactly.
      if(!Object.hasOwn(pictureData,link.resolvedPath))throw invalid('portable_picture_bytes_unavailable');
      const bytes=pictureData[link.resolvedPath],type=pictureType(bytes),digest=crypto.createHash('sha256').update(bytes).digest('hex');
      let media=mediaByDigest.get(digest);
      if(!media){let suffix=0;do{media=`ppt/media/crate-portable-${digest}${suffix?'-'+suffix:''}.${type.extension}`;suffix++;}while(find(media)||additions.some(e=>e.name===media));admit(media.length*3+PLANNED_PICTURE_OVERHEAD);mediaByDigest.set(digest,media);additions.push(newArchiveEntry(media));updates.set(media,bytes);contentOverrides.push({name:media,mime:type.mime});}
      let index=1,id;do{id='rIdCratePortable'+index++;}while(ids.has(id));ids.add(id);
      const relPrefix=relationships.root.name.includes(':')?relationships.root.name.split(':')[0]+':':'';
      const newRel=`<${relPrefix}Relationship Id="${id}" Type="${escapeXml(link.type)}" Target="${escapeXml(path.posix.relative(path.posix.dirname(owner),media))}"/>`;
      admit(Buffer.byteLength(newRel));newRels.push(newRel);
      for(const node of needs){const attribute=node.attrs.find(a=>OFFICE_REL_NAMESPACES.has(a.uri)&&a.local==='link'&&a.value===link.id);admit(attribute.prefix.length+id.length+PLANNED_EDIT_OVERHEAD);
        // Copied through a Buffer: the prefix may be a slice that keeps the whole slide XML alive.
        edits.push({offset:node.end-(node.selfClosing?2:1),value:Buffer.from(` ${attribute.prefix}:embed="${id}"`).toString()});}
    }
    edits.sort((a,b)=>b.offset-a.offset);
    if(newRels.length){rels=rels.slice(0,relationships.rootClose)+newRels.join('')+rels.slice(relationships.rootClose);updates.set(part,Buffer.from(rels));ownerEdits.set(owner,{edits,size:edits.reduce((size,edit)=>size+edit.value.length,Buffer.byteLength(xml))});}
  }
  if(!additions.length)return null;
  const typesEntry=locate('[Content_Types].xml');let types=yield typesEntry;const parsedTypes=partXml(types);if(parsedTypes.root.uri!==CONTENT_NS||parsedTypes.root.local!=='Types'||parsedTypes.root.selfClosing)throw invalid('invalid_content_types');
  const prefix=parsedTypes.root.name.includes(':')?parsedTypes.root.name.split(':')[0]+':':'';
  const newType=item=>`<${prefix}Override PartName="/${escapeXml(item.name)}" ContentType="${item.mime}"/>`;
  const typesSize=contentOverrides.reduce((size,item)=>size+Buffer.byteLength(newType(item)),Buffer.byteLength(types));admit(typesSize,typesSize);
  const newTypes=contentOverrides.map(newType).join('');
  types=types.slice(0,parsedTypes.rootClose)+newTypes+types.slice(parsedTypes.rootClose);updates.set(typesEntry.name,Buffer.from(types));
  return {updates,ownerEdits,additions};
}
function pictureLinks(links) { return links.filter(link=>/\/image$/u.test(link.type)); }
function addPictureCopies(buffer, originalLinks, pictureData) {
  const links=pictureLinks(originalLinks);if(!links.length)return buffer;
  const entries=readArchive(buffer),find=partFinder(entries),plan=planPictureCopies(links,find,pictureData);
  let step=plan.next();while(!step.done)step=plan.next(decoder.decode(inflate(step.value)));
  if(!step.value)return buffer;
  const {updates,ownerEdits,additions}=step.value;
  for(const [name,{edits}] of ownerEdits)if(!updates.has(name))updates.set(name,Buffer.from(applyOwnerEdits(decoder.decode(inflate(find(name))),edits)));
  return rebuildArchive(entries,updates,additions);
}
function rewriteLinks(buffer, documentPath, replacements, options = {}) {
  try {
    // Existing link-only behavior remains the default. Exact replacement map is
    // checked first for every dependency, including already-embedded pictures.
    const linked=rewriteLinksBasic(buffer,documentPath,replacements);
    if(options.portablePictures!==true)return linked;
    return addPictureCopies(linked,inspectLinks(buffer,documentPath),options.assetBytes||options.pictureData||Object.create(null));
  }catch(error){if(error?.code==='package_relationship_invalid')throw error;throw invalid('invalid_portable_picture_archive');}
}
// ---- Archive-handle entry points (parsers/zip-reader.js handles) ----

const MAX_RELS_TOTAL = 64 * 1024 * 1024;
const MAX_CENTRAL_DIRECTORY = 32 * 1024 * 1024;
const MAX_PLANNED_BYTES = 64 * 1024 * 1024;
const PARALLEL_PARTS = 8;
const COPY_CHUNK = 256 * 1024;
const U32 = 0xffffffff;
const O_NOFOLLOW = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;

// Normalizes failures as the buffered functions do. Admission-limit, system and
// writer errors keep their identity; the original error is kept as `cause`.
function relationshipError(error, reason) {
  if (error?.code === 'package_relationship_invalid' || isParserAdmissionError(error) || error?.syscall) return error;
  return Object.assign(invalid(reason), { cause: error });
}
function assertArchiveHandle(archive) {
  if (!archive || !Array.isArray(archive.entries) || typeof (archive.readEntryAsync || archive.readEntry) !== 'function') throw new TypeError('zip_archive_handle_required');
}
async function readArchiveXml(archive, entry) {
  if (entry.size > MAX_XML) throw invalid('relationship_part_too_large');
  const options = { maxOutputBytes: MAX_XML };
  return decoder.decode(archive.readEntryAsync ? await archive.readEntryAsync(entry, options) : archive.readEntry(entry, options));
}
// Checks every Central Directory record as readArchive does, then reads only
// the relationship parts, a few at a time. `keepXml` also returns each part that
// holds links with its XML, so a rewrite does not read it again.
async function readArchiveLinks(archive, documentPath, { skipRemoteHttp = false, onSkippedRemote = null, keepXml = false } = {}) {
  const names = new Set(), parts = []; let total = 0;
  for (const entry of archive.entries) {
    if (entry.nameValidUtf8 === false || isUnsafeEntryName(entry.path) || names.has(entry.path) || entry.flags & 1 || ![0, 8].includes(entry.method)) throw invalid();
    names.add(entry.path);
    if (!isRelationshipPart(entry.path)) continue;
    total += entry.size; parts.push(entry);
    if (total > MAX_RELS_TOTAL || parts.length > MAX_ENTRIES) throw invalid('relationship_parts_too_large');
  }
  const links = [], linkedParts = new Map();
  for (let at = 0; at < parts.length; at += PARALLEL_PARTS) {
    const batch = parts.slice(at, at + PARALLEL_PARTS), texts = await Promise.all(batch.map(entry => readArchiveXml(archive, entry)));
    batch.forEach((entry, i) => {
      const found = linksInPart(entry.path, texts[i], documentPath, skipRemoteHttp, onSkippedRemote);
      for (const link of found) links.push(link);
      if (keepXml && found.length) linkedParts.set(entry.path, { xml: texts[i], links: found });
    });
  }
  return { links, linkedParts };
}
/**
 * inspectLinks for an open zip-reader.js archive (either handle kind). Reads
 * and inflates only `.rels` entries: embedded media is never touched, so the
 * cost does not depend on the size of the presentation.
 *
 * options.skipRemoteHttp (default false) leaves http:// and https:// targets
 * out of the result instead of refusing the document, and passes each one to
 * options.onSkippedRemote when given. It is for discovery only; every rewrite
 * stays strict.
 */
async function inspectLinksFromArchive(archive, documentPath, options = {}) {
  assertArchiveHandle(archive);
  try { return (await readArchiveLinks(archive, documentPath, { skipRemoteHttp: options.skipRemoteHttp === true, onSkippedRemote: options.onSkippedRemote })).links; }
  catch (error) { throw relationshipError(error, 'invalid_relationship_archive'); }
}

async function readExact(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw invalid('source_changed');
    offset += bytesRead;
  }
  return buffer;
}
// Forward reader with one read-ahead window. Each refill allocates a new
// buffer, so a chunk already handed to a writer is never overwritten. The
// window only moves forward: a position before it (the directory may list
// entries in any order) is read exactly, without read-ahead, so no order makes
// the total read more than a small multiple of the file.
function createRangeReader(handle, fileSize) {
  let start = 0, window = Buffer.alloc(0);
  const readBehind = (position, length) => {
    if (position + length > fileSize) throw invalid();
    return readExact(handle, position, length);
  };
  const fill = async (position, length) => {
    if (position + length > fileSize) throw invalid();
    window = await readExact(handle, position, Math.min(Math.max(length, COPY_CHUNK), fileSize - position)); start = position;
  };
  return {
    async read(position, length) {
      if (position < start) return readBehind(position, length);
      if (position + length > start + window.length) await fill(position, length);
      return window.subarray(position - start, position - start + length);
    },
    // Between 1 and `max` bytes at `position`: whatever the window holds, or
    // one chunk when the position is behind it.
    async some(position, max) {
      if (position < start) return readBehind(position, Math.min(max, COPY_CHUNK));
      if (position >= start + window.length) await fill(position, 1);
      return window.subarray(position - start, Math.min(position - start + max, window.length));
    },
  };
}
// Hashes the output and hands it on, waiting for each write. A Writable is not
// ended; its error, or an early close, rejects the write in progress.
function createOutput(writer) {
  const hash = crypto.createHash('sha256'), isStream = writer && typeof writer !== 'function';
  if (isStream && ['write', 'on', 'off'].some(name => typeof writer[name] !== 'function')) throw new TypeError('rewrite_writer_invalid');
  let size = 0, failure = null, wake = null;
  const fail = error => { failure ||= error; wake?.(); };
  const onClose = () => fail(new Error('rewrite_writer_closed'));
  if (isStream) { writer.on('error', fail); writer.on('close', onClose); }
  return {
    get size() { return size; },
    get failure() { return failure; },
    async write(chunk) {
      if (!chunk.length) return;
      if (isStream && !failure && (writer.destroyed || writer.writableEnded)) fail(writer.errored || new Error('rewrite_writer_closed'));
      if (failure) throw failure;
      hash.update(chunk); size += chunk.length;
      if (isStream) {
        await new Promise(resolve => { wake = resolve; writer.write(chunk, error => { if (error) fail(error); resolve(); }); });
        wake = null;
      } else if (writer) {
        try { await writer(chunk); } catch (error) { fail(error); }
      }
      if (failure) throw failure;
    },
    finish() { const sha256 = hash.digest('hex'); return { size, sha256, contentFingerprint: `${size}:${sha256}` }; },
    // After a failure the error listener stays: a Writable emits 'error' late.
    dispose() { if (isStream) { writer.off('close', onClose); if (!failure) writer.off('error', fail); } },
  };
}

// The archive handle exposes neither raw Central Directory records nor raw
// entry bytes, so the copy reads them itself, requiring each record to match
// the handle's entry. Returns the records and the directory's offset.
async function readRawDirectory(handle, fileSize, entries) {
  const tailStart = Math.max(0, fileSize - 65557), tail = await readExact(handle, tailStart, fileSize - tailStart);
  let end = tail.length - 22;
  while (end >= 0 && !(tail.readUInt32LE(end) === 0x06054b50 && end + 22 + tail.readUInt16LE(end + 20) === tail.length)) end--;
  if (end < 0) throw invalid();
  let size = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
  if (tail.readUInt16LE(end + 10) === 0xffff || size === U32 || offset === U32) {
    const locatorAt = tailStart + end - 20;
    const locator = locatorAt >= 0 ? await readExact(handle, locatorAt, 20) : null;
    if (locator?.readUInt32LE(0) === 0x07064b50) {
      const recordAt = Number(locator.readBigUInt64LE(8));
      if (!Number.isSafeInteger(recordAt) || recordAt + 56 > locatorAt) throw invalid();
      const record = await readExact(handle, recordAt, 56);
      if (record.readUInt32LE(0) !== 0x06064b50) throw invalid();
      size = Number(record.readBigUInt64LE(40)); offset = Number(record.readBigUInt64LE(48));
    }
  }
  if (size > MAX_CENTRAL_DIRECTORY || !Number.isSafeInteger(offset) || offset + size > tailStart + end) throw invalid();
  const directory = await readExact(handle, offset, size), records = []; let cursor = 0;
  for (const entry of entries) {
    if (cursor + 46 > size || directory.readUInt32LE(cursor) !== 0x02014b50) throw invalid();
    const nameEnd = cursor + 46 + directory.readUInt16LE(cursor + 28), next = nameEnd + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32);
    if (next > size || directory.readUInt32LE(cursor + 16) !== entry.crc32 || !directory.subarray(cursor + 46, nameEnd).equals(entry.nameBytes)) throw invalid('source_changed');
    records.push(directory.subarray(cursor, next)); cursor = next;
  }
  if (cursor !== size) throw invalid();
  return { records, offset };
}
// Drops any ZIP64 field (its sizes describe the source) and puts `values`, the
// fields that no longer fit in 32 bits, in front of the remaining extra data.
function replaceZip64Extra(extra, values) {
  const kept = []; let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const next = cursor + 4 + extra.readUInt16LE(cursor + 2);
    if (next > extra.length) break;
    if (extra.readUInt16LE(cursor) !== 1) kept.push(extra.subarray(cursor, next));
    cursor = next;
  }
  kept.push(extra.subarray(cursor));
  if (values.length) {
    const field = Buffer.alloc(4 + values.length * 8); field.writeUInt16LE(1); field.writeUInt16LE(values.length * 8, 2);
    values.forEach((value, i) => field.writeBigUInt64LE(BigInt(value), 4 + i * 8)); kept.unshift(field);
  }
  const result = Buffer.concat(kept); if (result.length > 0xffff) throw invalid();
  return result;
}
// Same header edits as rewriteLinksBasic: sizes move from any data descriptor
// into the header, everything else is kept. ZIP64 fields appear only if needed.
function outputLocalHeader(raw, flags, crc, compressed, size) {
  const big = compressed >= U32 || size >= U32, nameEnd = 30 + raw.readUInt16LE(26), extra = replaceZip64Extra(raw.subarray(nameEnd), big ? [size, compressed] : []);
  const header = Buffer.concat([raw.subarray(0, nameEnd), extra]);
  if (big) header.writeUInt16LE(Math.max(45, header.readUInt16LE(4)), 4);
  header.writeUInt16LE(flags & ~8, 6); header.writeUInt32LE(crc, 14); header.writeUInt32LE(big ? U32 : compressed, 18); header.writeUInt32LE(big ? U32 : size, 22); header.writeUInt16LE(extra.length, 28);
  return header;
}
function outputCentralRecord(raw, flags, crc, compressed, size, offset) {
  const nameEnd = 46 + raw.readUInt16LE(28), extraEnd = nameEnd + raw.readUInt16LE(30);
  const values = [size, compressed, offset].filter(value => value >= U32), extra = replaceZip64Extra(raw.subarray(nameEnd, extraEnd), values);
  const record = Buffer.concat([raw.subarray(0, nameEnd), extra, raw.subarray(extraEnd)]);
  if (values.length) record.writeUInt16LE(Math.max(45, record.readUInt16LE(6)), 6);
  record.writeUInt16LE(flags & ~8, 8); record.writeUInt32LE(crc, 16); record.writeUInt32LE(Math.min(compressed, U32), 20); record.writeUInt32LE(Math.min(size, U32), 24);
  record.writeUInt16LE(extra.length, 30); record.writeUInt16LE(0, 34); record.writeUInt32LE(Math.min(offset, U32), 42);
  return record;
}
function outputDirectoryEnd(count, size, offset) {
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Math.min(count, 0xffff), 8); end.writeUInt16LE(Math.min(count, 0xffff), 10); end.writeUInt32LE(Math.min(size, U32), 12); end.writeUInt32LE(Math.min(offset, U32), 16);
  if (count < 0xffff && size < U32 && offset < U32) return end;
  const record = Buffer.alloc(56), locator = Buffer.alloc(20);
  record.writeUInt32LE(0x06064b50); record.writeBigUInt64LE(44n, 4); record.writeUInt16LE(45, 12); record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(BigInt(count), 24); record.writeBigUInt64LE(BigInt(count), 32); record.writeBigUInt64LE(BigInt(size), 40); record.writeBigUInt64LE(BigInt(offset), 48);
  locator.writeUInt32LE(0x07064b50); locator.writeBigUInt64LE(BigInt(offset + size), 8); locator.writeUInt32LE(1, 16);
  return Buffer.concat([record, locator, end]);
}
// What the rewrite changes: new contents for relationship parts, content types
// and added pictures, and edits for slides, whose XML is read again and
// rewritten only when it is written out. Everything the plan keeps, apart from
// the caller's picture bytes, counts towards MAX_PLANNED_BYTES.
async function planArchiveRewrite(archive, links, linkedParts, replacements, options) {
  const updates = new Map(); let ownerEdits = new Map(), additions = [], planned = 0;
  const admit = (bytes, partSize = 0) => { if (partSize > MAX_XML) throw invalid('relationship_part_too_large'); planned += bytes; if (planned > MAX_PLANNED_BYTES) throw invalid('rewrite_plan_too_large'); };
  for (const [name, part] of linkedParts) { const xml = rewritePartTargets(part.xml, part.links, replacements); admit(Buffer.byteLength(xml)); updates.set(name, Buffer.from(xml)); }
  const pictures = options.portablePictures === true ? pictureLinks(links) : [];
  if (pictures.length) {
    const find = partFinder(archive.entries.map(entry => ({ name: entry.path, uncompressedSize: entry.size, source: entry })));
    const plan = planPictureCopies(pictures, find, options.assetBytes || options.pictureData || Object.create(null), admit);
    let step = plan.next();
    while (!step.done) step = plan.next(updates.get(step.value.name)?.toString() ?? await readArchiveXml(archive, step.value.source));
    if (step.value) { for (const [name, bytes] of step.value.updates) updates.set(name, bytes); ({ ownerEdits, additions } = step.value); }
  }
  for (const [name, bytes] of updates) if (/\.(?:xml|rels)$/iu.test(name) && bytes.length > MAX_XML) throw invalid('relationship_part_too_large');
  for (const { size } of ownerEdits.values()) if (size > MAX_XML) throw invalid('relationship_part_too_large');
  return { updates, ownerEdits, additions };
}
async function copyRange(reader, output, position, length) {
  for (const end = position + length; position < end;) { const chunk = await reader.some(position, end - position); await output.write(chunk); position += chunk.length; }
}
async function writeRewrittenArchive(handle, archive, { updates, ownerEdits, additions }, output) {
  const { records, offset: directoryOffset } = await readRawDirectory(handle, archive.fileSize, archive.entries);
  const reader = createRangeReader(handle, directoryOffset), centrals = [], ranges = []; let copied = 0;
  const emit = async (rawLocal, rawCentral, flags, method, bytes) => {
    const data = method === 0 ? bytes : zlib.deflateRawSync(bytes), crc = crc32(bytes), offset = output.size;
    await output.write(outputLocalHeader(rawLocal, flags, crc, data.length, bytes.length)); await output.write(data);
    centrals.push(outputCentralRecord(rawCentral, flags, crc, data.length, bytes.length, offset));
  };
  for (const [index, entry] of archive.entries.entries()) {
    const start = entry.localHeaderOffset, fixed = await reader.read(start, 30);
    if (fixed.readUInt32LE(0) !== 0x04034b50 || fixed.readUInt16LE(6) !== entry.flags || fixed.readUInt16LE(8) !== entry.method || fixed.readUInt16LE(26) !== entry.nameBytes.length) throw invalid();
    const headerLength = 30 + entry.nameBytes.length + fixed.readUInt16LE(28);
    // Overlapping entries could make the reads and the output far larger than
    // the source, so the running total of headers and data is bounded before
    // they are read, and the ranges are compared at the end.
    copied += headerLength + entry.compressedSize;
    if (copied > directoryOffset) throw invalid();
    const raw = Buffer.from(await reader.read(start, headerLength)), dataStart = start + headerLength;
    if (!raw.subarray(30, 30 + entry.nameBytes.length).equals(entry.nameBytes) || dataStart + entry.compressedSize > directoryOffset) throw invalid();
    ranges.push([start, dataStart + entry.compressedSize]);
    const edits = updates.has(entry.path) ? null : ownerEdits.get(entry.path)?.edits;
    const bytes = edits ? Buffer.from(applyOwnerEdits(await readArchiveXml(archive, entry), edits)) : updates.get(entry.path);
    if (bytes) { await emit(raw, records[index], entry.flags, entry.method, bytes); continue; }
    const offset = output.size;
    await output.write(outputLocalHeader(raw, entry.flags, entry.crc32, entry.compressedSize, entry.size));
    await copyRange(reader, output, dataStart, entry.compressedSize);
    centrals.push(outputCentralRecord(records[index], entry.flags, entry.crc32, entry.compressedSize, entry.size, offset));
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges.some((range, i) => i && range[0] < ranges[i - 1][1])) throw invalid();
  for (const entry of additions) await emit(entry.local, entry.central, entry.flags, entry.method, updates.get(entry.name));
  const offset = output.size, central = Buffer.concat(centrals);
  await output.write(central); await output.write(outputDirectoryEnd(centrals.length, central.length, offset));
}
const SOURCE_IDENTITY_KEYS = ['dev', 'ino', 'size', 'mtimeMs'];
function isSameSource(stats, identity) { return SOURCE_IDENTITY_KEYS.every(key => stats[key] === identity[key]); }
function hasSourceIdentity(archive) { return SOURCE_IDENTITY_KEYS.every(key => Number.isFinite(archive.sourceIdentity?.[key])) && archive.sourceIdentity.size === archive.fileSize; }
/**
 * rewriteLinks for an open zip-reader.js archive: one forward pass that copies
 * every unchanged entry's raw bytes in bounded chunks and hashes the output on
 * the way. Output bytes equal rewriteLinks' for the same input; ZIP64 input,
 * which rewriteLinks refuses, stays valid. A document without links is copied
 * byte for byte.
 *
 * The file is opened a second time for the copy, so the handle must carry a
 * complete `sourceIdentity` (openZipArchiveAsync) to prove it is the same file.
 * A handle without one (openZipArchive) is refused before anything is written.
 *
 * `writer` is an async function, a Writable (not ended here), or null to only
 * compute the fingerprint. When this rejects, discard what the writer received.
 * options: portablePictures and assetBytes/pictureData as for rewriteLinks;
 * sourcePath when the archive's file is not `documentPath`, which then only
 * serves to resolve relative targets.
 * Returns { changed, size, sha256, contentFingerprint }.
 */
async function rewriteLinksToStream(archive, documentPath, replacements, writer = null, options = {}) {
  assertArchiveHandle(archive);
  if (!hasSourceIdentity(archive)) throw invalid('source_identity_required');
  const output = createOutput(writer); let handle = null;
  try {
    handle = await fs.promises.open(options.sourcePath || documentPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const before = await handle.stat();
    if (!before.isFile() || !isSameSource(before, archive.sourceIdentity)) throw invalid('source_changed');
    const { links, linkedParts } = await readArchiveLinks(archive, documentPath, { keepXml: true });
    if (!links.length) await copyRange(createRangeReader(handle, before.size), output, 0, before.size);
    else {
      if (archive.entries.some(entry => isSignaturePart(entry.path))) throw invalid('signed_document_requires_native_relink');
      await writeRewrittenArchive(handle, archive, await planArchiveRewrite(archive, links, linkedParts, replacements, options), output);
    }
    if (!isSameSource(await handle.stat(), before)) throw invalid('source_changed');
    if (output.failure) throw output.failure;
    return { changed: links.length > 0, ...output.finish() };
  } catch (error) {
    throw error === output.failure ? error : relationshipError(error, 'invalid_portable_picture_archive');
  } finally {
    output.dispose();
    await handle?.close();
  }
}
module.exports = { inspectLinks, rewriteLinks, inspectLinksFromArchive, rewriteLinksToStream, resolveLocalTarget, relationshipParts, readArchive };
