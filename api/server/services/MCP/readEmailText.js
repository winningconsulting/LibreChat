const path = require('path');
const PostalMime = require('postal-mime');
const { MCP_RESOURCE_MIME_EXTENSIONS } = require('@librechat/api');

/** Messages attached inside messages are opened this many levels deep. */
const MAX_EMAIL_DEPTH = 3;

/** Attachments of one message that are read; the rest are listed by name only. */
const MAX_EMAIL_ATTACHMENTS = 20;
/** Time to read one message with everything attached to it; later attachments are skipped. */
const EMAIL_READ_TIMEOUT_MS = 5 * 60 * 1000;

/** Limits handed to the parser, well under its defaults, against crafted messages. */
const PARSE_OPTIONS = {
  forceRfc822Attachments: true,
  maxNestingDepth: 50,
  maxPartCount: 1000,
  maxHeadersSize: 512 * 1024,
};

const GENERIC_MIME_TYPES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/x-download',
  'application/download',
]);

const MIME_BY_EXTENSION = Object.fromEntries(
  Object.entries(MCP_RESOURCE_MIME_EXTENSIONS).map(([mimeType, ext]) => [ext, mimeType]),
);

/** HTML's Latin-1 entity names, in the order of their code points from U+00A0 to U+00FF. */
const LATIN1_ENTITIES = (
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn ' +
  'sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave ' +
  'Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ' +
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN ' +
  'szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute ' +
  'icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml ' +
  'yacute thorn yuml'
).split(' ');

const NAMED_ENTITIES = {
  ...Object.fromEntries(LATIN1_ENTITIES.map((name, i) => [name, String.fromCodePoint(0xa0 + i)])),
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  euro: '\u20ac',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  bull: '\u2022',
  hellip: '\u2026',
  trade: '\u2122',
};

/** Elements whose content is not text the reader should see. */
const SKIPPED_ELEMENTS = new Set(['script', 'style', 'head']);
/** Elements whose end starts a new line. */
const BLOCK_ELEMENTS = new Set([
  'p',
  'div',
  'tr',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'blockquote',
]);
const TAG_NAME = /^<(\/?)([a-z][a-z0-9]*)/i;

/**
 * Removes the tags of an HTML body in one pass, so that malformed HTML costs no more than its
 * length. Block ends and `<br>` become line breaks and table cells a space. Scripts, styles, the
 * head and comments are dropped, and when one is not closed the rest of the body goes with it.
 * A `<` that does not open a tag stays as text.
 */
function stripTags(html) {
  let out = '';
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf('<', index);
    if (open === -1) {
      out += html.slice(index);
      break;
    }
    out += html.slice(index, open);
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      if (close === -1) {
        break;
      }
      index = close + 3;
      continue;
    }
    const next = html[open + 1] ?? '';
    if (!/[a-z/!?]/i.test(next)) {
      out += '<';
      index = open + 1;
      continue;
    }
    const end = html.indexOf('>', open + 1);
    if (end === -1) {
      out += html.slice(open);
      break;
    }
    index = end + 1;
    const tag = TAG_NAME.exec(html.slice(open, end + 1));
    if (!tag) {
      continue;
    }
    const closing = tag[1] === '/';
    const name = tag[2].toLowerCase();
    if (!closing && SKIPPED_ELEMENTS.has(name)) {
      const endTag = new RegExp(`</${name}(?![a-z0-9])`, 'gi');
      endTag.lastIndex = index;
      const found = endTag.exec(html);
      const after = found ? html.indexOf('>', endTag.lastIndex) : -1;
      if (after === -1) {
        break;
      }
      index = after + 1;
    } else if (name === 'br' || (closing && BLOCK_ELEMENTS.has(name))) {
      out += '\n';
    } else if (!closing && (name === 'td' || name === 'th')) {
      out += ' ';
    }
  }
  return out;
}

/** Plain text of an HTML body: blocks become lines, tags and scripts go, entities are decoded. */
function htmlToText(html) {
  return stripTags(String(html))
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
      if (code[0] === '#') {
        const value =
          code[1] === 'x' || code[1] === 'X'
            ? parseInt(code.slice(2), 16)
            : parseInt(code.slice(1), 10);
        return Number.isSafeInteger(value) && value > 0 && value <= 0x10ffff
          ? String.fromCodePoint(value)
          : match;
      }
      return NAMED_ENTITIES[code] ?? match;
    })
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Line breaks, other control characters and bidirectional overrides. */
function isUnsafeChar(char) {
  const code = char.codePointAt(0);
  return (
    code < 0x20 ||
    code === 0x7f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** A name or type from the message, safe to show: no line breaks or control characters. */
function clean(value, max = 200) {
  return Array.from(String(value ?? ''), (char) => (isUnsafeChar(char) ? ' ' : char))
    .join('')
    .trim()
    .slice(0, max);
}

function formatAddress(address) {
  if (!address) {
    return '';
  }
  if (Array.isArray(address.group)) {
    const members = address.group.map(formatAddress).filter(Boolean).join(', ');
    return clean(address.name ? `${address.name}: ${members}` : members, 1000);
  }
  const name = clean(address.name);
  const email = clean(address.address);
  return name && email ? `${name} <${email}>` : name || email;
}

function formatAddresses(list) {
  if (!list) {
    return '';
  }
  return (Array.isArray(list) ? list : [list]).map(formatAddress).filter(Boolean).join(', ');
}

/** The type an attachment is read as: the one it declares, or its name's when that is generic. */
function attachmentMimeType(attachment, filename) {
  const declared = clean(attachment.mimeType, 100).toLowerCase().split(';')[0].trim();
  if (declared && !GENERIC_MIME_TYPES.has(declared)) {
    return declared;
  }
  return MIME_BY_EXTENSION[path.extname(filename).toLowerCase()] ?? declared;
}

function isAttachedMessage(mimeType, filename) {
  return mimeType === 'message/rfc822' || path.extname(filename).toLowerCase() === '.eml';
}

/**
 * Reads an e-mail message for the model: who sent it, to whom, when, the subject, the body, and
 * the text of its attachments. Each attachment goes through `readAttachment`, the reader a
 * connector file goes through; an attached message is opened the same way, up to
 * `MAX_EMAIL_DEPTH` levels. Inline images of the body are left out and other images are named.
 *
 * @param {Buffer | Uint8Array} raw - The message as sent (RFC 5322).
 * @param {object} options
 * @param {(file: { filename: string, mimeType: string, content: Buffer }) => Promise<string | undefined>} options.readAttachment
 * @param {number} [options.depth]
 * @returns {Promise<string>}
 */
async function readEmailText(raw, { readAttachment, timeoutMs = EMAIL_READ_TIMEOUT_MS }) {
  return (await readMessage(raw, { readAttachment, deadline: Date.now() + timeoutMs })).text;
}

/**
 * Reads one message and returns its text with its subject, so that a message attached to
 * another one without a file name can be named after its subject.
 *
 * @param {Buffer | Uint8Array} raw
 * @param {object} options
 * @param {(file: { filename: string, mimeType: string, content: Buffer }) => Promise<string | undefined>} options.readAttachment
 * @param {number} options.deadline - When to stop starting new attachments.
 * @param {number} [options.depth]
 * @returns {Promise<{ subject: string, text: string }>}
 */
async function readMessage(raw, { readAttachment, deadline, depth = 1 }) {
  const email = await PostalMime.parse(raw, PARSE_OPTIONS);
  const subject = clean(email.subject, 1000);

  const lines = [];
  const add = (label, value) => {
    if (value) {
      lines.push(`${label}: ${value}`);
    }
  };
  add('From', formatAddresses(email.from));
  add('To', formatAddresses(email.to));
  add('Cc', formatAddresses(email.cc));
  add('Date', clean(email.date, 100));
  add('Subject', subject);

  const attachments = (email.attachments ?? []).filter(
    (attachment) => !(attachment.related && /^image\//i.test(attachment.mimeType ?? '')),
  );
  const names = attachments.map(
    (attachment, index) => clean(attachment.filename) || `attachment-${index + 1}`,
  );

  const body = email.text?.trim() || (email.html ? htmlToText(email.html) : '');
  const parts = [];

  for (const [index, attachment] of attachments.entries()) {
    const filename = names[index];
    const mimeType = attachmentMimeType(attachment, filename);
    let text;
    if (index >= MAX_EMAIL_ATTACHMENTS) {
      text = `(Not read: only the first ${MAX_EMAIL_ATTACHMENTS} attachments are read.)`;
    } else if (mimeType.startsWith('image/')) {
      text = '(An image: its text is not read.)';
    } else if (Date.now() >= deadline) {
      text = '(Not read: the time to read this message ran out.)';
    } else {
      const content = Buffer.from(attachment.content ?? []);
      try {
        if (isAttachedMessage(mimeType, filename)) {
          if (depth < MAX_EMAIL_DEPTH) {
            const attached = await readMessage(content, {
              readAttachment,
              deadline,
              depth: depth + 1,
            });
            text = attached.text;
            if (!clean(attachment.filename) && attached.subject) {
              names[index] = `${clean(attached.subject, 200)}.eml`;
            }
          } else {
            text = `(Not opened: messages are opened ${MAX_EMAIL_DEPTH} levels deep.)`;
          }
        } else {
          text = (await readAttachment({ filename, mimeType, content }))?.trim();
          text = text || '(No text was found in it.)';
        }
      } catch (error) {
        text = `(Its text could not be read: ${clean(error?.message || 'unknown error', 300)}.)`;
      }
    }
    parts.push(`--- Attachment "${names[index]}" ---\n${text}`);
  }

  add('Attachments', names.join(', '));
  const text = [lines.join('\n'), body || '(The message has no text.)', ...parts].join('\n\n');
  return { subject, text };
}

module.exports = {
  readEmailText,
  htmlToText,
  LATIN1_ENTITIES,
  MAX_EMAIL_DEPTH,
  MAX_EMAIL_ATTACHMENTS,
  EMAIL_READ_TIMEOUT_MS,
};
