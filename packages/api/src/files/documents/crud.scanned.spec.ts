import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { readScannedPdf } from './scanned';
import { parseDocument } from './crud';

jest.mock('./scanned', () => ({ readScannedPdf: jest.fn() }));

/** pdf.js as it reads a scan: one page, and no text on it. */
jest.mock(
  'pdfjs-dist/legacy/build/pdf.mjs',
  () => ({
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({ getTextContent: async () => ({ items: [] }) }),
      }),
    }),
  }),
  { virtual: true },
);

describe('parseDocument with a PDF that has no text', () => {
  let dir: string;
  let file: Express.Multer.File;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'parser-'));
    const path = join(dir, 'scan.pdf');
    writeFileSync(path, '%PDF-1.4 scanned');
    file = { originalname: 'scan.pdf', path, mimetype: 'application/pdf' } as Express.Multer.File;
    jest.mocked(readScannedPdf).mockReset();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads it with OCR', async () => {
    jest.mocked(readScannedPdf).mockResolvedValue('Texto lido por OCR');
    const document = await parseDocument({ file });
    expect(readScannedPdf).toHaveBeenCalledWith(file.path);
    expect(document.text).toBe('Texto lido por OCR');
  });

  it('still reports no text when OCR reads nothing or is off', async () => {
    jest.mocked(readScannedPdf).mockResolvedValue('');
    await expect(parseDocument({ file })).rejects.toThrow('No text found in document');
  });

  it('never runs OCR for documents that are not PDFs', async () => {
    const odt = {
      originalname: 'empty.odt',
      path: join(__dirname, 'empty.odt'),
      mimetype: 'application/vnd.oasis.opendocument.text',
    } as Express.Multer.File;
    await expect(parseDocument({ file: odt })).rejects.toThrow();
    expect(readScannedPdf).not.toHaveBeenCalled();
  });
});
