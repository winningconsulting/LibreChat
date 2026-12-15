import path from 'node:path';
import type { EmbeddedResource, ToolContentPart } from '../types';

export const DEFAULT_MCP_RESOURCE_BLOB_MAX_BYTES: number = 25 * 1024 * 1024;
export const DEFAULT_MCP_RESOURCE_BLOB_MAX_FILES: number = 10;

export const MCP_RESOURCE_MIME_EXTENSIONS: {
  readonly 'application/pdf': '.pdf';
  readonly 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx';
  readonly 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx';
  readonly 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx';
  readonly 'application/vnd.ms-excel': '.xls';
  readonly 'application/vnd.oasis.opendocument.text': '.odt';
  readonly 'application/vnd.oasis.opendocument.spreadsheet': '.ods';
  readonly 'text/csv': '.csv';
  readonly 'text/plain': '.txt';
  readonly 'text/markdown': '.md';
  readonly 'application/json': '.json';
  readonly 'message/rfc822': '.eml';
  readonly 'image/png': '.png';
  readonly 'image/jpeg': '.jpg';
  readonly 'image/webp': '.webp';
} = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'text/csv': '.csv',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'message/rfc822': '.eml',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

/** Other names a file of an allowed type commonly carries. */
const MCP_RESOURCE_EXTENSION_ALIASES: Readonly<Record<string, string>> = {
  '.jpeg': '.jpg',
  '.text': '.txt',
  '.log': '.txt',
  '.markdown': '.md',
};

const TEXT_RESOURCE_MIME_TYPES: ReadonlySet<string> = new Set([
  'text/csv',
  'text/plain',
  'text/markdown',
  'application/json',
]);

/** A label that says nothing about the content, so the file name decides the type. */
const GENERIC_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/x-download',
  'application/download',
]);

/** Names a text file usually carries; such a file stays text even when its lines look like mail. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['.txt', '.md', '.csv', '.json']);

/** Bytes looked at to tell whether a file is an e-mail message. */
const EMAIL_SNIFF_BYTES = 16 * 1024;

/** A header field name (RFC 5322): printable ASCII without the colon. */
const EMAIL_HEADER_LINE = /^[\x21-\x39\x3b-\x7e]+:/;

/** Headers at least one of which, besides From, an e-mail message carries. */
const EMAIL_HEADERS: ReadonlySet<string> = new Set([
  'date',
  'subject',
  'to',
  'mime-version',
  'message-id',
]);

/**
 * Whether the bytes are an e-mail message (RFC 5322): a header block of well-formed fields, with a
 * From field and another field every message has, before the first blank line. Outlook hands an
 * attached message over this way, often under a generic type and with the subject for a name.
 */
export function looksLikeEmail(buffer: Buffer): boolean {
  const head = buffer.subarray(0, EMAIL_SNIFF_BYTES).toString('latin1');
  const blank = head.search(/\r?\n\r?\n/);
  if ((blank === -1 ? head : head.slice(0, blank)).includes('\0')) {
    return false;
  }
  const lines = head.split(/\r?\n/);
  const names = new Set<string>();
  let ended = false;
  for (const [index, line] of lines.entries()) {
    if (line === '') {
      ended = index > 0;
      break;
    }
    if (/^[ \t]/.test(line)) {
      if (index === 0) {
        return false;
      }
      continue;
    }
    if (!EMAIL_HEADER_LINE.test(line)) {
      return false;
    }
    names.add(line.slice(0, line.indexOf(':')).toLowerCase());
  }
  if (!ended && buffer.length <= EMAIL_SNIFF_BYTES) {
    return false;
  }
  return names.has('from') && [...names].some((name) => EMAIL_HEADERS.has(name));
}

/** Image blobs are kept as images in the conversation (with a preview), not as files to download. */
export function isImageResourceMimeType(mimeType: string): boolean {
  return mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp';
}

export type AllowedMCPResourceMimeType = keyof typeof MCP_RESOURCE_MIME_EXTENSIONS;

export type ValidatedResourceBlob = {
  filename: string;
  mimeType: AllowedMCPResourceMimeType;
  buffer: Buffer;
  uri: string;
};

export type ExtractResourceBlobsResult = {
  resources: ValidatedResourceBlob[];
  content: ToolContentPart[];
};

export class MCPResourceBlobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MCPResourceBlobError';
  }
}

function getMCPResourceBlobMaxBytes(): number {
  const raw = process.env.MCP_RESOURCE_BLOB_MAX_BYTES;
  if (!raw) {
    return DEFAULT_MCP_RESOURCE_BLOB_MAX_BYTES;
  }

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MCP_RESOURCE_BLOB_MAX_BYTES;
}

function getMCPResourceBlobMaxFiles(): number {
  const raw = process.env.MCP_RESOURCE_BLOB_MAX_FILES;
  if (!raw) {
    return DEFAULT_MCP_RESOURCE_BLOB_MAX_FILES;
  }

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MCP_RESOURCE_BLOB_MAX_FILES;
}

function getBase64Padding(data: string): number {
  if (data.endsWith('==')) {
    return 2;
  }
  if (data.endsWith('=')) {
    return 1;
  }
  return 0;
}

function estimateBase64Bytes(data: string): number {
  const padding = getBase64Padding(data);
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

function isEmbeddedResource(item: ToolContentPart): item is EmbeddedResource {
  return item.type === 'resource';
}

function hasBlob(
  resource: EmbeddedResource['resource'],
): resource is EmbeddedResource['resource'] & { blob: string } {
  return 'blob' in resource && typeof resource.blob === 'string' && resource.blob.length > 0;
}

function filenameFromUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const leaf = segments[segments.length - 1] ?? '';
    return decodeURIComponent(leaf);
  } catch {
    const segments = uri.split('/').filter(Boolean);
    const leaf = segments[segments.length - 1] ?? '';
    try {
      return decodeURIComponent(leaf);
    } catch {
      return leaf;
    }
  }
}

function assertSafeFilename(filename: string): void {
  if (!filename || filename === '.' || filename === '..') {
    throw new MCPResourceBlobError('MCP resource blob filename is missing or invalid');
  }

  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('\0') ||
    filename.includes('..')
  ) {
    throw new MCPResourceBlobError('MCP resource blob filename must not contain path segments');
  }

  if (path.basename(filename) !== filename) {
    throw new MCPResourceBlobError('MCP resource blob filename must be a single path segment');
  }
}

function isAllowedMimeType(mimeType: string): mimeType is AllowedMCPResourceMimeType {
  return Object.prototype.hasOwnProperty.call(MCP_RESOURCE_MIME_EXTENSIONS, mimeType);
}

function mimeTypeForExtension(ext: string): AllowedMCPResourceMimeType | undefined {
  return (Object.keys(MCP_RESOURCE_MIME_EXTENSIONS) as AllowedMCPResourceMimeType[]).find(
    (mimeType) => MCP_RESOURCE_MIME_EXTENSIONS[mimeType] === ext,
  );
}

/**
 * Settles an e-mail message's type and name when the bytes are one and the label does not say
 * otherwise: `message/rfc822`, a generic type, or `text/plain` on a file not named as text. The
 * name an attached message carries is its subject, so `.eml` is added unless it is there already,
 * and runs of dots (common in subjects) are folded so the name passes the path check.
 */
function resolveEmail(
  mimeType: string,
  filename: string,
  buffer: Buffer,
): { mimeType: 'message/rfc822'; filename: string } | undefined {
  const ext = path.extname(filename).toLowerCase();
  const labelAllows =
    mimeType === 'message/rfc822' ||
    GENERIC_MIME_TYPES.has(mimeType) ||
    (mimeType === 'text/plain' && !TEXT_EXTENSIONS.has(ext));
  if (!labelAllows || !looksLikeEmail(buffer)) {
    return undefined;
  }
  const folded =
    filename
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+|\.+$/g, '')
      .trim() || 'message';
  return {
    mimeType: 'message/rfc822',
    filename: path.extname(folded).toLowerCase() === '.eml' ? folded : `${folded}.eml`,
  };
}

/**
 * Settles the file's type and name. The type must be allowed and match the name's extension.
 * A file without an extension gets the one of its type; a file sent with a generic type such as
 * `application/octet-stream` takes the type its extension names. The signature check that
 * follows still decides whether the bytes are what the type says.
 */
function resolveMimeAndFilename(
  mimeType: string,
  filename: string,
): { mimeType: AllowedMCPResourceMimeType; filename: string } {
  const rawExt = path.extname(filename).toLowerCase();
  const ext = MCP_RESOURCE_EXTENSION_ALIASES[rawExt] ?? rawExt;

  if (GENERIC_MIME_TYPES.has(mimeType)) {
    const fromExtension = ext ? mimeTypeForExtension(ext) : undefined;
    if (!fromExtension) {
      throw new MCPResourceBlobError(
        `MCP resource blob type cannot be told from "${mimeType}" and extension "${rawExt}"`,
      );
    }
    return { mimeType: fromExtension, filename };
  }

  if (!isAllowedMimeType(mimeType)) {
    throw new MCPResourceBlobError(`MCP resource blob MIME type is not allowed: ${mimeType}`);
  }

  const expectedExt = MCP_RESOURCE_MIME_EXTENSIONS[mimeType];
  if (!rawExt) {
    return { mimeType, filename: `${filename}${expectedExt}` };
  }
  if (ext !== expectedExt) {
    throw new MCPResourceBlobError(
      `MCP resource blob extension "${rawExt}" does not match MIME type "${mimeType}"`,
    );
  }

  return { mimeType, filename };
}

function startsWith(buffer: Buffer, bytes: number[], offset = 0): boolean {
  return (
    buffer.length >= offset + bytes.length && bytes.every((byte, i) => buffer[offset + i] === byte)
  );
}

function hasImageSignature(buffer: Buffer, mimeType: AllowedMCPResourceMimeType): boolean {
  if (mimeType === 'image/png') {
    return startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  if (mimeType === 'image/jpeg') {
    return startsWith(buffer, [0xff, 0xd8, 0xff]);
  }
  return (
    startsWith(buffer, [0x52, 0x49, 0x46, 0x46]) && startsWith(buffer, [0x57, 0x45, 0x42, 0x50], 8)
  );
}

function assertImageSignature(buffer: Buffer, mimeType: AllowedMCPResourceMimeType): void {
  if (!hasImageSignature(buffer, mimeType)) {
    const label = mimeType.slice('image/'.length).toUpperCase();
    throw new MCPResourceBlobError(`MCP resource blob is not a valid ${label} image`);
  }
}

function assertFileSignature(buffer: Buffer, mimeType: AllowedMCPResourceMimeType): void {
  if (isImageResourceMimeType(mimeType)) {
    assertImageSignature(buffer, mimeType);
    return;
  }

  if (mimeType === 'application/pdf') {
    if (buffer.length < 5 || buffer.subarray(0, 5).toString('utf8') !== '%PDF-') {
      throw new MCPResourceBlobError('MCP resource blob is not a valid PDF');
    }
    return;
  }

  if (mimeType === 'message/rfc822') {
    if (!looksLikeEmail(buffer)) {
      throw new MCPResourceBlobError('MCP resource blob is not a valid e-mail message');
    }
    return;
  }

  if (TEXT_RESOURCE_MIME_TYPES.has(mimeType)) {
    if (buffer.subarray(0, 8192).includes(0)) {
      throw new MCPResourceBlobError('MCP resource blob is not a text file');
    }
    return;
  }

  if (mimeType === 'application/vnd.ms-excel') {
    if (!startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
      throw new MCPResourceBlobError('MCP resource blob is not a valid Excel 97-2003 workbook');
    }
    return;
  }

  const isZip =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08);

  if (!isZip) {
    throw new MCPResourceBlobError('MCP resource blob is not a valid Office or OpenDocument file');
  }
}

function validateResourceBlob(item: EmbeddedResource): ValidatedResourceBlob {
  const { resource } = item;
  if (!hasBlob(resource)) {
    throw new MCPResourceBlobError('MCP resource is missing a blob');
  }

  if (!resource.uri || typeof resource.uri !== 'string') {
    throw new MCPResourceBlobError('MCP resource blob is missing a URI');
  }

  if (resource.uri.startsWith('ui://')) {
    throw new MCPResourceBlobError('UI resources cannot be persisted as file attachments');
  }

  const mimeTypeRaw = resource.mimeType;
  if (!mimeTypeRaw || typeof mimeTypeRaw !== 'string') {
    throw new MCPResourceBlobError('MCP resource blob is missing a MIME type');
  }

  const uriFilename = filenameFromUri(resource.uri);

  const maxBytes = getMCPResourceBlobMaxBytes();
  const estimatedBytes = estimateBase64Bytes(resource.blob);
  if (estimatedBytes > maxBytes) {
    throw new MCPResourceBlobError(
      `MCP resource blob exceeds maximum size of ${maxBytes} bytes: ${estimatedBytes} bytes`,
    );
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(resource.blob, 'base64');
  } catch {
    throw new MCPResourceBlobError('MCP resource blob is not valid base64');
  }

  if (buffer.length === 0) {
    throw new MCPResourceBlobError('MCP resource blob decoded to an empty file');
  }

  if (buffer.length > maxBytes) {
    throw new MCPResourceBlobError(
      `MCP resource blob exceeds maximum size of ${maxBytes} bytes: ${buffer.length} bytes`,
    );
  }

  const email = resolveEmail(mimeTypeRaw, uriFilename, buffer);
  assertSafeFilename(email?.filename ?? uriFilename);
  const { mimeType, filename } = email ?? resolveMimeAndFilename(mimeTypeRaw, uriFilename);

  assertFileSignature(buffer, mimeType);

  return {
    filename,
    mimeType,
    buffer,
    uri: resource.uri,
  };
}

/**
 * Extracts opted-in MCP embedded resource blobs, validates them, and returns
 * tool content with those resource parts removed so base64 never reaches the model.
 */
export function extractAndValidateResourceBlobs(
  content: ToolContentPart[] | undefined,
): ExtractResourceBlobsResult {
  const parts = content ?? [];
  const resources: ValidatedResourceBlob[] = [];
  const kept: ToolContentPart[] = [];
  const maxFiles = getMCPResourceBlobMaxFiles();

  for (const item of parts) {
    if (!isEmbeddedResource(item) || !hasBlob(item.resource)) {
      kept.push(item);
      continue;
    }

    if (item.resource.uri?.startsWith('ui://')) {
      kept.push(item);
      continue;
    }

    if (resources.length >= maxFiles) {
      throw new MCPResourceBlobError(
        `MCP tool result exceeds maximum of ${maxFiles} resource blobs`,
      );
    }

    resources.push(validateResourceBlob(item));
  }

  return { resources, content: kept };
}
