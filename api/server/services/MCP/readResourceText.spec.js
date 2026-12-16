const path = require('path');
const fs = require('fs');

const mockHandleFileUpload = jest.fn();
const mockParseText = jest.fn();
const mockCheckCapability = jest.fn(async () => true);

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  parseText: (...args) => mockParseText(...args),
  countTokens: async (text) => Math.ceil(text.length / 4),
}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: () => ({ handleFileUpload: mockHandleFileUpload }),
}));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));
jest.mock('~/server/services/Config', () => ({
  checkCapability: (...args) => mockCheckCapability(...args),
}));

const { READ_ONLY_NOTE } = require('@librechat/api');
const { readResourceText, withResourceText, readWithoutKeeping } = require('./readResourceText');

const req = (fileConfig) => ({ user: { id: 'user1' }, config: { fileConfig } });
const pdf = {
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4'),
  uri: 'file:///report.pdf',
};
const storedPdf = { file_id: 'file-1', filename: 'report.pdf' };

describe('readResourceText', () => {
  const originalRag = process.env.RAG_API_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.RAG_API_URL;
  });

  afterAll(() => {
    if (originalRag === undefined) {
      delete process.env.RAG_API_URL;
    } else {
      process.env.RAG_API_URL = originalRag;
    }
  });

  it('reads a PDF with the document parser and frames it like an upload', async () => {
    let seenPath;
    mockHandleFileUpload.mockImplementation(async ({ file }) => {
      seenPath = file.path;
      expect(fs.readFileSync(file.path).toString()).toBe('%PDF-1.4');
      expect(file.mimetype).toBe('application/pdf');
      return { text: 'Quarterly figures' };
    });

    const text = await readResourceText({ req: req(), resource: pdf, storedFile: storedPdf });

    expect(text).toBe('Attached document(s):\n```md\n# "report.pdf"\nQuarterly figures\n```');
    expect(fs.existsSync(seenPath)).toBe(false);
  });

  it('leaves images to the chat', async () => {
    const text = await readResourceText({
      req: req(),
      resource: { ...pdf, filename: 'chart.png', mimeType: 'image/png' },
    });
    expect(text).toBe('');
    expect(mockHandleFileUpload).not.toHaveBeenCalled();
  });

  it('says so when the file has no text', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: '   ' });
    const text = await readResourceText({ req: req(), resource: pdf, storedFile: storedPdf });
    expect(text).toBe('Attached document "report.pdf": no text was found in it.');
  });

  it('says so when the reader fails, without throwing', async () => {
    mockHandleFileUpload.mockRejectedValue(new Error('No text found in document'));
    const text = await readResourceText({ req: req(), resource: pdf, storedFile: storedPdf });
    expect(text).toBe(
      'Attached document "report.pdf": its text could not be read (No text found in document).',
    );
  });

  it('cuts text past the attachment limit and tells the model how much it got', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'word '.repeat(4000) });
    const text = await readResourceText({
      req: req({ fileTokenLimit: 100 }),
      resource: pdf,
      storedFile: storedPdf,
    });
    expect(text).toMatch(/\[Cut at the attachment text limit: only the first [\d,]+ of 20,000 /);
    expect(text.length).toBeLessThan(2000);
  });

  it('fits the text into one tool result for the context the chat runs with', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'a'.repeat(300000) });
    const request = { ...req(), body: { endpoint: 'litellm', maxContextTokens: 200000 } };
    const text = await readResourceText({ req: request, resource: pdf, storedFile: storedPdf });
    // 200,000 tokens x 0.3 x 4 = 240,000 characters per tool result, less room for the frame.
    expect(text).toContain('only the first 238,000 of 300,000 characters');
    expect(text.length).toBeLessThan(240000);
  });

  it('uses the endpoint tool result limit when one is set', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'b'.repeat(50000) });
    const request = {
      user: { id: 'user1' },
      config: { endpoints: { custom: [{ name: 'litellm', maxToolResultChars: 12000 }] } },
      body: { endpoint: 'litellm' },
    };
    const text = await readResourceText({ req: request, resource: pdf, storedFile: storedPdf });
    expect(text).toContain('only the first 10,000 of 50,000 characters');
  });

  it('reads plain text natively when no reader service is set', async () => {
    mockParseText.mockResolvedValue({ text: 'hello' });
    const text = await readResourceText({
      req: req(),
      resource: {
        ...pdf,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello'),
      },
      storedFile: { file_id: 'file-2', filename: 'notes.txt' },
    });
    expect(mockParseText).toHaveBeenCalledWith(
      expect.objectContaining({ file_id: 'file-2', allowNativeFallback: true }),
    );
    expect(text).toContain('# "notes.txt"\nhello');
  });

  it('gives the reader a file id of its own when the file is not stored', async () => {
    mockParseText.mockResolvedValue({ text: 'hello' });
    await readResourceText({
      req: req(),
      resource: {
        ...pdf,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello'),
      },
    });
    const { file_id } = mockParseText.mock.calls[0][0];
    expect(typeof file_id).toBe('string');
    expect(file_id.length).toBeGreaterThan(0);
  });

  it('keeps quotes and line breaks in a name out of the frame', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'x' });
    const text = await readResourceText({
      req: req(),
      resource: pdf,
      storedFile: { file_id: 'f', filename: 'a"b\nc.pdf' },
    });
    expect(text).toContain('# "a b c.pdf"');
  });

  it('reads an e-mail message with its attachments, each through the upload readers', async () => {
    const seen = [];
    mockHandleFileUpload.mockImplementation(async ({ file }) => {
      seen.push({ name: file.originalname, type: file.mimetype, path: file.path });
      expect(fs.readFileSync(file.path).toString()).toBe('%PDF-1.4');
      return { text: 'Texto da proposta' };
    });
    const raw = [
      'From: Sender <sender@example.com>',
      'To: recipient@example.com',
      'Subject: Proposta',
      'Date: Mon, 14 Dec 2026 15:10:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Segue a proposta.',
      '--b',
      'Content-Type: application/pdf; name="Proposta.pdf"',
      'Content-Disposition: attachment; filename="Proposta.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.4').toString('base64'),
      '--b--',
    ].join('\r\n');

    const text = await readResourceText({
      req: req(),
      resource: {
        filename: 'Proposta.eml',
        mimeType: 'message/rfc822',
        buffer: Buffer.from(raw),
        uri: 'file:///Proposta.eml',
      },
      storedFile: { file_id: 'mail-1', filename: 'Proposta.eml' },
    });

    expect(text).toContain('# "Proposta.eml"\nFrom: Sender <sender@example.com>');
    expect(text).toContain('Segue a proposta.');
    expect(text).toContain('--- Attachment "Proposta.pdf" ---\nTexto da proposta');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'Proposta.pdf', type: 'application/pdf' });
    expect(path.basename(seen[0].path)).toBe('attachment-1.pdf');
    expect(fs.existsSync(seen[0].path)).toBe(false);
  });
});

describe('withResourceText', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.RAG_API_URL;
  });

  it('adds the read text to each stored file, in order, and none to images', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'pdf text' });
    const persist = jest.fn(async (resources) =>
      resources.map((resource, index) => ({ file_id: `id-${index}`, filename: resource.filename })),
    );
    const image = { ...pdf, filename: 'chart.png', mimeType: 'image/png' };

    const stored = await withResourceText(persist)([pdf, image], { req: req() });

    expect(persist).toHaveBeenCalledTimes(1);
    expect(stored[0].readText).toContain('pdf text');
    expect(stored[1]).toEqual({ file_id: 'id-1', filename: 'chart.png' });
  });
});

describe('readWithoutKeeping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.RAG_API_URL;
  });

  it('reads a document without storing it', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'pdf text' });
    const persist = jest.fn();

    const result = await readWithoutKeeping(persist)([pdf], { req: req() });

    expect(persist).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0].file_id).toBeUndefined();
    expect(result[0].readText).toContain('pdf text');
  });

  it('tells the model once, after the last document, that the files were only read', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'pdf text' });
    const second = { ...pdf, filename: 'notes.pdf', uri: 'file:///notes.pdf' };

    const result = await readWithoutKeeping(jest.fn())([pdf, second], { req: req() });

    expect(result[0].readText).not.toContain(READ_ONLY_NOTE);
    expect(result[1].readText.endsWith(READ_ONLY_NOTE)).toBe(true);
  });

  it('adds no note when only images came back', async () => {
    const image = { ...pdf, filename: 'chart.png', mimeType: 'image/png' };
    const persist = jest.fn(async () => [{ file_id: 'img-1', filename: 'chart.png' }]);

    const result = await readWithoutKeeping(persist)([image], { req: req() });

    expect(result).toEqual([{ file_id: 'img-1', filename: 'chart.png' }]);
  });

  it('stores images, which have no text to read', async () => {
    mockHandleFileUpload.mockResolvedValue({ text: 'pdf text' });
    const image = { ...pdf, filename: 'chart.png', mimeType: 'image/png' };
    const persist = jest.fn(async (resources) =>
      resources.map((resource) => ({ file_id: 'img-1', filename: resource.filename })),
    );

    const result = await readWithoutKeeping(persist)([pdf, image], { req: req() });

    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0][0]).toEqual([image]);
    expect(result).toEqual([
      expect.objectContaining({ readText: expect.stringContaining('pdf text') }),
      { file_id: 'img-1', filename: 'chart.png' },
    ]);
  });
});
