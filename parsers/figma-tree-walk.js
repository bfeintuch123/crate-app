'use strict';

// Preorder, with one cursor per ancestor (including for very wide pages).
// Returning false stops the search, and 'skip' prunes only this subtree.
function walk(root, visit, leave = null, page = null) {
  if (!root || typeof root !== 'object') return;
  const stack = [{ node: root, page, next: -1 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.next === -1) {
      if (frame.node.type === 'CANVAS') frame.page = frame.node;
      const action = visit(frame.node, frame.page, frame);
      if (action === false) return;
      frame.children = action === 'skip' ? null : frame.node.children;
      frame.next = 0;
    }
    if (Array.isArray(frame.children) && frame.next < frame.children.length) {
      const node = frame.children[frame.next++];
      if (node && typeof node === 'object') stack.push({ node, page: frame.page, next: -1 });
    } else {
      if (leave) leave(frame);
      stack.pop();
    }
  }
}

function find(root, id, enclosing = false, page = null) {
  if (!id) return null;
  let result = null;
  walk(root, (node, canvas) => {
    if (node.id !== id) return;
    result = enclosing ? canvas : node;
    return result ? false : 'skip';
  }, null, page);
  return result;
}

function setOwn(map, key, value) {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

function collectNode(node, out) {
  if (out.present) out.present.add(node.id);
  if (out.imageRefs || out.nodeIds) {
    let render = node.exportSettings?.length > 0;
    for (const paints of [node.fills, node.strokes, node.background]) {
      if (!Array.isArray(paints)) continue;
      for (const paint of paints) {
        if (paint?.type !== 'IMAGE') continue;
        render = true;
        if (!out.imageRefs) continue;
        for (const ref of [paint.imageRef, paint.gifRef]) {
          if (typeof ref !== 'string' || !ref) continue;
          const required = ref === paint.imageRef;
          if (!out.imageRefs.has(ref) || (required && out.refNames[ref]?.gifOnly)) {
            const name = node.name || node.id || ref;
            setOwn(out.refNames, ref, required ? name : { gifOnly: true, name });
            out.imageRefs.add(ref);
          }
        }
      }
    }
    if (render && out.nodeIds) {
      out.nodeIds.push(node.id);
      // Dependency walks have no nodeIds. Their image refs belong to the
      // instance, but their off-page export settings do not.
      if (node.exportSettings?.length > 0) out.exportNodeIds?.push(node.id);
      setOwn(out.nodeNames, node.id, node.name || node.id);
    }
  }
  if (!out.references) return;
  const add = value => out.parser._addNodeReference(value, out.references);
  add(node.componentId);
  if (node.componentProperties && typeof node.componentProperties === 'object') {
    for (const property of Object.values(node.componentProperties)) {
      add(property?.value);
      add(property?.defaultValue);
    }
  }
  if (node.componentPropertyDefinitions && typeof node.componentPropertyDefinitions === 'object') {
    for (const definition of Object.values(node.componentPropertyDefinitions)) add(definition?.defaultValue);
  }
}

function collect(root, out) {
  walk(root, node => collectNode(node, out));
}

// A scope may be decided by the last child, with dependencies earlier in
// the file. Flatten once, recording each subtree's exclusive end. Consume
// only selected ranges in page-first, then breadth-first reference order.
function indexDocument(document, targetId) {
  const nodes = [];
  const ends = [];
  const first = new Map();
  let page = null;
  let blocked = null;
  walk(document, (node, canvas, frame) => {
    frame.start = nodes.length;
    nodes.push(node);
    if (node.id !== undefined && !first.has(node.id)) first.set(node.id, frame.start);
    // A matching node outside a canvas prunes its descendants for page
    // resolution only. Later siblings can still supply the first match.
    if (!page && !blocked && targetId && node.id === targetId) {
      page = canvas;
      blocked = frame;
    }
  }, frame => {
    ends[frame.start] = nodes.length;
    if (blocked === frame) blocked = null;
  });
  return {
    page,
    byId: id => nodes[first.get(id)] || null,
    collectScope(root, out, confirmId) {
      const references = new Set();
      const seen = new Uint8Array(nodes.length);
      let confirmed = false;
      function consume(start, output) {
        for (let i = start; i < ends[start];) {
          if (seen[i]) {
            i = ends[i];
            continue;
          }
          seen[i] = 1;
          collectNode(nodes[i], output);
          if (confirmId && nodes[i].id === confirmId) confirmed = true;
          i++;
        }
      }
      const candidate = first.get(root?.id);
      const start = candidate !== undefined && nodes[candidate] === root ? candidate : nodes.indexOf(root);
      if (start >= 0) consume(start, { ...out, references });
      else collect(root, { ...out, references });
      const onPage = confirmed;
      const dependencies = { ...out, references, nodeIds: null };
      // Set iteration includes newly appended ids, and breaks cycles.
      for (const id of references) {
        if (first.has(id)) consume(first.get(id), dependencies);
        else out.missing?.add(id);
      }
      return onPage;
    },
  };
}

module.exports = { find, collect, indexDocument, setOwn };
