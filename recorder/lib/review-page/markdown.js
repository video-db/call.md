'use strict';

/** The summary's Markdown on the browser call page. */

const { esc, LINK } = require('./util');

/**
 * A small, safe subset of markdown for summary.md: headings, lists, bold,
 * italics, code, https links. An image shows as a link to it (the page loads
 * nothing from the web). Everything is escaped first.
 */
function miniMarkdown(text) {
  const inline = (s) => {
    // Code spans first, so nothing inside them is read as formatting.
    const codes = [];
    const marked = String(s).replace(/`([^`]+)`/g, (_, code) => `\u0000${codes.push(code) - 1}\u0000`);
    return esc(marked)
      .replace(/!\[([^\]]*)\]\((https:\/\/[^\s)"'<>]+)\)/g, (_, alt, url) => LINK(url, alt.trim() || 'Image'))
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => alt)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)"'<>]+)\)/g, (_, label, url) => LINK(url, label))
      .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
  };
  const out = [];
  let list = null; // {tag, items}
  let fence = null; // lines of a fenced code block
  const flush = () => {
    if (list) out.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`);
    list = null;
  };
  const item = (tag, html) => {
    if (list && list.tag !== tag) flush();
    list = list || { tag, items: [] };
    list.items.push(html);
  };
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    let mt;
    if (fence) {
      if (/^\s*```/.test(line)) {
        out.push(`<pre dir="auto"><code>${esc(fence.join('\n'))}</code></pre>`);
        fence = null;
      } else {
        fence.push(raw);
      }
    } else if (/^\s*```/.test(line)) {
      flush();
      fence = [];
    } else if (!line.trim()) {
      flush();
    } else if ((mt = /^(#{1,4})\s+(.*)$/.exec(line))) {
      flush();
      const h = Math.max(3, mt[1].length + 1);
      out.push(`<h${h} dir="auto">${inline(mt[2])}</h${h}>`);
    } else if ((mt = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line))) {
      item('ul', `<li class="${mt[1] === ' ' ? 'todo' : 'done'}" dir="auto">${inline(mt[2])}</li>`);
    } else if ((mt = /^\s*[-*+]\s+(.*)$/.exec(line))) {
      item('ul', `<li dir="auto">${inline(mt[1])}</li>`);
    } else if ((mt = /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line))) {
      item('ol', `<li dir="auto">${inline(mt[1])}</li>`);
    } else if ((mt = /^\s*>\s?(.*)$/.exec(line))) {
      flush();
      out.push(`<blockquote dir="auto">${inline(mt[1])}</blockquote>`);
    } else {
      flush();
      out.push(`<p dir="auto">${inline(line)}</p>`);
    }
  }
  flush();
  if (fence) out.push(`<pre dir="auto"><code>${esc(fence.join('\n'))}</code></pre>`);
  return out.join('\n');
}

module.exports = { miniMarkdown };
