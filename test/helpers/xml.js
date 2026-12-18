// A small XML parser for the tests, with the part of the DOM that the extension uses on
// DASH manifests (commands.js, media.js). In the browser that is the built-in DOMParser;
// node has none, and the tests should run without installing anything.
'use strict';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, name) => {
    if (name[0] === '#') {
      return String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
    }
    if (!(name in ENTITIES)) throw new Error('unknown entity ' + match);
    return ENTITIES[name];
  });
}

class Node {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }

  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map(child => child.textContent).join('');
  }

  // All elements below this node, in document order
  descendants() {
    const found = [];
    for (const child of this.childNodes) {
      if (child.nodeType !== 1) continue;
      found.push(child);
      found.push(...child.descendants());
    }
    return found;
  }

  getElementsByTagName(name) {
    return this.descendants().filter(element => name === '*' || element.nodeName === name);
  }

  getElementsByTagNameNS(namespace, localName) {
    if (namespace !== '*') throw new Error('only the "*" namespace is supported');
    return this.descendants().filter(element => localName === '*' || element.localName === localName);
  }
}

class Element extends Node {
  constructor(name) {
    super(1);
    this.nodeName = name;
    this.localName = name.slice(name.indexOf(':') + 1);
    this.attributes = [];
  }

  getAttribute(name) {
    const attribute = this.attributes.find(a => a.name === name);
    return attribute ? attribute.value : null;
  }
}

function parse(text) {
  const doc = new Node(9);
  let current = doc;
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|([\s\S])/g;
  const append = node => {
    node.parentNode = current;
    current.childNodes.push(node);
  };
  for (let match; (match = token.exec(text));) {
    const [, cdata, close, open, attributes, selfClosing, chars, junk] = match;
    if (junk !== undefined) throw new Error('unexpected "' + junk + '" at ' + match.index);
    if (cdata !== undefined || chars !== undefined) {
      const value = cdata !== undefined ? cdata : decode(chars);
      if (current === doc) {
        if (value.trim()) throw new Error('text outside the root element');
        continue;
      }
      const node = new Node(3);
      node.data = value;
      append(node);
    } else if (open !== undefined) {
      const element = new Element(open);
      const pair = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      for (let a; (a = pair.exec(attributes));) {
        element.attributes.push({ name: a[1], value: decode(a[2] !== undefined ? a[2] : a[3]) });
      }
      if (current === doc && doc.childNodes.some(child => child.nodeType === 1)) throw new Error('two root elements');
      append(element);
      if (!selfClosing) current = element;
    } else if (close !== undefined) {
      if (current === doc || current.nodeName !== close) throw new Error('unexpected </' + close + '>');
      current = current.parentNode;
    }
  }
  if (current !== doc) throw new Error('<' + current.nodeName + '> is not closed');
  doc.documentElement = doc.childNodes.find(child => child.nodeType === 1) || null;
  if (!doc.documentElement) throw new Error('no root element');
  return doc;
}

// Like the browser's DOMParser: text that isn't well-formed gives a document with a
// <parsererror> element instead of an exception.
class DOMParser {
  parseFromString(text) {
    try {
      return parse(text);
    } catch (e) {
      return parse('<parsererror>' + String(e.message).replace(/[<&]/g, ' ') + '</parsererror>');
    }
  }
}

module.exports = { DOMParser, parse };
