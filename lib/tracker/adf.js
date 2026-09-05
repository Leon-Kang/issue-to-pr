/**
 * Atlassian Document Format → plain text.
 *
 * The one thing this must not do is lose images. Jira's own markdown rendering
 * turns every embedded image into `![](blob:...)`, which is unreachable, so the
 * screenshot disappears from the text with nothing left to indicate it existed.
 * Here a media node becomes `[image: filename]` and is also reported as an
 * anchor, because *where* a screenshot sits is what ties it to the requirement
 * or comment it belongs to.
 */

function mediaName(attrs = {}) {
  return attrs.alt || attrs.title || attrs.filename || attrs.id || 'unnamed';
}

function inlineText(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(inlineText).join('');

  switch (node.type) {
    case 'text': {
      const link = (node.marks ?? []).find((mark) => mark.type === 'link');
      const code = (node.marks ?? []).some((mark) => mark.type === 'code');
      let text = node.text ?? '';
      if (code) text = `\`${text}\``;
      return link?.attrs?.href ? `${text} (${link.attrs.href})` : text;
    }
    case 'hardBreak':
      return '\n';
    case 'mention':
      return `@${node.attrs?.text?.replace(/^@/, '') ?? node.attrs?.id ?? 'someone'}`;
    case 'emoji':
      return node.attrs?.shortName ?? '';
    case 'inlineCard':
    case 'blockCard':
      return node.attrs?.url ?? '';
    case 'date':
      return node.attrs?.timestamp ?? '';
    case 'status':
      return `[${node.attrs?.text ?? ''}]`;
    case 'media':
    case 'inlineMedia':
      return `[image: ${mediaName(node.attrs)}]`;
    default:
      return inlineText(node.content);
  }
}

function blockText(node, depth = 0) {
  if (!node) return [];
  const indent = '  '.repeat(depth);
  const children = node.content ?? [];

  switch (node.type) {
    case 'doc':
    case 'blockquote':
      return children.flatMap((child) => blockText(child, depth));
    case 'paragraph':
      return [indent + inlineText(children)];
    case 'heading':
      return [`${'#'.repeat(node.attrs?.level ?? 1)} ${inlineText(children)}`];
    case 'codeBlock':
      return ['```' + (node.attrs?.language ?? ''), inlineText(children), '```'];
    case 'rule':
      return ['---'];
    case 'bulletList':
      return children.flatMap((item) => blockText(item, depth).map((line, index) => (index === 0 ? `${indent}- ${line.trim()}` : line)));
    case 'orderedList':
      return children.flatMap((item, position) =>
        blockText(item, depth).map((line, index) => (index === 0 ? `${indent}${position + 1}. ${line.trim()}` : line)),
      );
    case 'listItem':
    case 'taskList':
    case 'taskItem':
      return children.flatMap((child) => blockText(child, depth));
    case 'panel':
      return [`[${node.attrs?.panelType ?? 'note'}]`, ...children.flatMap((child) => blockText(child, depth))];
    case 'table':
      return children.flatMap((row) => blockText(row, depth));
    case 'tableRow':
      return [children.map((cell) => blockText(cell, 0).join(' ').trim()).join(' | ')];
    case 'tableHeader':
    case 'tableCell':
      return children.flatMap((child) => blockText(child, depth));
    case 'mediaSingle':
    case 'mediaGroup':
      return children.map((child) => `[image: ${mediaName(child.attrs)}]`);
    case 'media':
      return [`[image: ${mediaName(node.attrs)}]`];
    default:
      return children.length > 0 ? children.flatMap((child) => blockText(child, depth)) : [];
  }
}

/** Renders a document, or returns a string unchanged (Jira Server sends wiki markup). */
export function adfToText(document) {
  if (document == null) return '';
  if (typeof document === 'string') return document;
  return blockText(document)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Lists every image in the document with the text that precedes it.
 *
 * `precedingText` is what makes an unreadable screenshot usable: it says which
 * requirement, step, or comment the image was attached to, so the agent can
 * name the gap precisely instead of asking "what is in the screenshot?".
 */
export function attachmentAnchors(document) {
  if (document == null || typeof document === 'string') return [];

  const anchors = [];
  let lastText = '';
  let index = 0;

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }

    if (node.type === 'media' || node.type === 'inlineMedia') {
      anchors.push({
        filename: mediaName(node.attrs),
        id: node.attrs?.id ?? null,
        blockIndex: index,
        precedingText: lastText.slice(-200),
      });
      return;
    }

    if (node.type === 'paragraph' || node.type === 'heading') {
      const text = inlineText(node.content).trim();
      index += 1;
      if (text) lastText = text;
      return;
    }

    walk(node.content);
  };

  walk(document);
  return anchors;
}

/**
 * Builds an ADF document from plain text.
 *
 * Blank lines separate paragraphs; single newlines become hard breaks, which is
 * how a three-line status comment survives the round trip.
 */
export function textToAdf(text) {
  const paragraphs = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => block.split('\n'))
    .filter((lines) => lines.some((line) => line.trim() !== ''));

  const content = paragraphs.map((lines) => ({
    type: 'paragraph',
    content: lines.flatMap((line, index) => [
      ...(index > 0 ? [{ type: 'hardBreak' }] : []),
      ...(line.length > 0 ? [{ type: 'text', text: line }] : []),
    ]),
  }));

  return { type: 'doc', version: 1, content: content.length > 0 ? content : [{ type: 'paragraph', content: [] }] };
}
