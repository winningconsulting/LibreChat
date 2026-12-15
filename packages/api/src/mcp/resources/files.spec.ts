import type { ToolContentPart } from '../types';
import {
  DEFAULT_MCP_RESOURCE_BLOB_MAX_FILES,
  MCPResourceBlobError,
  extractAndValidateResourceBlobs,
  looksLikeEmail,
} from './files';

function pdfBlob(extra = ''): string {
  return Buffer.from(`%PDF-1.4\n${extra}%%EOF`).toString('base64');
}

function zipBlob(): string {
  return Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]).toString('base64');
}

const EMAIL = [
  'From: Sender <sender@example.com>',
  'To: recipient@example.com',
  'Subject: Pedido de proposta',
  'Date: Mon, 14 Dec 2026 15:10:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'O texto do anexo é lido.',
].join('\r\n');

function emailBlob(text = EMAIL): string {
  return Buffer.from(text).toString('base64');
}

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('png-body'),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([1, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
]);

function resourcePart({
  uri,
  mimeType,
  blob,
}: {
  uri: string;
  mimeType: string;
  blob: string;
}): ToolContentPart {
  return {
    type: 'resource',
    resource: {
      uri,
      mimeType,
      blob,
    },
  };
}

describe('extractAndValidateResourceBlobs', () => {
  const originalMaxBytes = process.env.MCP_RESOURCE_BLOB_MAX_BYTES;
  const originalMaxFiles = process.env.MCP_RESOURCE_BLOB_MAX_FILES;

  afterEach(() => {
    if (originalMaxBytes === undefined) {
      delete process.env.MCP_RESOURCE_BLOB_MAX_BYTES;
    } else {
      process.env.MCP_RESOURCE_BLOB_MAX_BYTES = originalMaxBytes;
    }
    if (originalMaxFiles === undefined) {
      delete process.env.MCP_RESOURCE_BLOB_MAX_FILES;
    } else {
      process.env.MCP_RESOURCE_BLOB_MAX_FILES = originalMaxFiles;
    }
  });

  it('returns empty resources and keeps non-blob content when none are present', () => {
    const content: ToolContentPart[] = [
      { type: 'text', text: 'hello' },
      {
        type: 'resource',
        resource: {
          uri: 'https://example.com/doc',
          mimeType: 'text/plain',
          text: 'note',
        },
      },
    ];

    const result = extractAndValidateResourceBlobs(content);
    expect(result.resources).toEqual([]);
    expect(result.content).toEqual(content);
  });

  it('extracts a valid PDF blob and strips it from returned content', () => {
    const blob = pdfBlob();
    const content: ToolContentPart[] = [
      { type: 'text', text: 'Created report.pdf' },
      resourcePart({
        uri: 'wdocs://file/11111111-1111-1111-1111-111111111111/report.pdf',
        mimeType: 'application/pdf',
        blob,
      }),
    ];

    const result = extractAndValidateResourceBlobs(content);
    expect(result.content).toEqual([{ type: 'text', text: 'Created report.pdf' }]);
    expect(result.resources).toHaveLength(1);
    expect(result.resources[0]).toMatchObject({
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      uri: 'wdocs://file/11111111-1111-1111-1111-111111111111/report.pdf',
    });
    expect(result.resources[0].buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(JSON.stringify(result)).not.toContain(blob);
  });

  it('accepts pptx and xlsx zip signatures', () => {
    const blob = zipBlob();
    const content: ToolContentPart[] = [
      resourcePart({
        uri: 'wdocs://file/a/deck.pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        blob,
      }),
      resourcePart({
        uri: 'wdocs://file/b/sheet.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        blob,
      }),
    ];

    const result = extractAndValidateResourceBlobs(content);
    expect(result.resources.map((r) => r.filename)).toEqual(['deck.pptx', 'sheet.xlsx']);
    expect(result.content).toEqual([]);
  });

  it('keeps ui:// resources in content', () => {
    const content: ToolContentPart[] = [
      {
        type: 'resource',
        resource: {
          uri: 'ui://widget/1',
          mimeType: 'text/html',
          text: '<div/>',
          blob: pdfBlob(),
        },
      },
    ];

    const result = extractAndValidateResourceBlobs(content);
    expect(result.resources).toEqual([]);
    expect(result.content).toEqual(content);
  });

  it('rejects disallowed MIME types', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'wdocs://file/a/page.html',
          mimeType: 'text/html',
          blob: Buffer.from('<p>hi</p>').toString('base64'),
        }),
      ]),
    ).toThrow(MCPResourceBlobError);
  });

  it('accepts Word, OpenDocument and Excel 97-2003 files by their signatures', () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]).toString(
      'base64',
    );
    const result = extractAndValidateResourceBlobs([
      resourcePart({
        uri: 'file:///report.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        blob: zipBlob(),
      }),
      resourcePart({
        uri: 'file:///notes.odt',
        mimeType: 'application/vnd.oasis.opendocument.text',
        blob: zipBlob(),
      }),
      resourcePart({
        uri: 'file:///figures.ods',
        mimeType: 'application/vnd.oasis.opendocument.spreadsheet',
        blob: zipBlob(),
      }),
      resourcePart({ uri: 'file:///old.xls', mimeType: 'application/vnd.ms-excel', blob: ole }),
    ]);
    expect(result.resources.map((r) => r.filename)).toEqual([
      'report.docx',
      'notes.odt',
      'figures.ods',
      'old.xls',
    ]);
  });

  it('rejects an Excel 97-2003 file whose bytes are not one', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'file:///old.xls',
          mimeType: 'application/vnd.ms-excel',
          blob: zipBlob(),
        }),
      ]),
    ).toThrow('not a valid Excel 97-2003 workbook');
  });

  it('accepts text files, under their common names too', () => {
    const text = (value: string) => Buffer.from(value).toString('base64');
    const result = extractAndValidateResourceBlobs([
      resourcePart({ uri: 'file:///a.csv', mimeType: 'text/csv', blob: text('a,b\n1,2') }),
      resourcePart({ uri: 'file:///b.txt', mimeType: 'text/plain', blob: text('olá') }),
      resourcePart({ uri: 'file:///server.log', mimeType: 'text/plain', blob: text('line') }),
      resourcePart({ uri: 'file:///c.markdown', mimeType: 'text/markdown', blob: text('# c') }),
      resourcePart({ uri: 'file:///d.json', mimeType: 'application/json', blob: text('{}') }),
    ]);
    expect(result.resources.map((r) => r.mimeType)).toEqual([
      'text/csv',
      'text/plain',
      'text/plain',
      'text/markdown',
      'application/json',
    ]);
  });

  it('rejects a text file that holds binary bytes', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'file:///b.txt',
          mimeType: 'text/plain',
          blob: Buffer.from([0x68, 0x00, 0x69]).toString('base64'),
        }),
      ]),
    ).toThrow('not a text file');
  });

  it('names a file without an extension after its type', () => {
    const result = extractAndValidateResourceBlobs([
      resourcePart({ uri: 'file:///download', mimeType: 'application/pdf', blob: pdfBlob() }),
    ]);
    expect(result.resources[0].filename).toBe('download.pdf');
  });

  it('takes the type from the extension when the file came with a generic type', () => {
    const result = extractAndValidateResourceBlobs([
      resourcePart({
        uri: 'file:///Proposta.pdf',
        mimeType: 'application/octet-stream',
        blob: pdfBlob(),
      }),
    ]);
    expect(result.resources[0]).toMatchObject({
      filename: 'Proposta.pdf',
      mimeType: 'application/pdf',
    });
  });

  it('still checks the bytes of a file typed by its extension', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'file:///Proposta.pdf',
          mimeType: 'application/octet-stream',
          blob: zipBlob(),
        }),
      ]),
    ).toThrow('not a valid PDF');
  });

  it('rejects a generic type when the extension names no allowed type', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'file:///setup.exe',
          mimeType: 'application/octet-stream',
          blob: zipBlob(),
        }),
      ]),
    ).toThrow(MCPResourceBlobError);
  });

  it('rejects extension/MIME mismatches', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'wdocs://file/a/report.pptx',
          mimeType: 'application/pdf',
          blob: pdfBlob(),
        }),
      ]),
    ).toThrow(/does not match MIME type/);
  });

  it('rejects path segments in filenames', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'wdocs://file/a/..%2Freport.pdf',
          mimeType: 'application/pdf',
          blob: pdfBlob(),
        }),
      ]),
    ).toThrow(/path segments/);
  });

  it('rejects oversized base64 before decoding when possible', () => {
    process.env.MCP_RESOURCE_BLOB_MAX_BYTES = '16';
    const large = 'A'.repeat(64);
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'wdocs://file/a/report.pdf',
          mimeType: 'application/pdf',
          blob: large,
        }),
      ]),
    ).toThrow(/exceeds maximum size/);
  });

  it('rejects too many resource blobs', () => {
    process.env.MCP_RESOURCE_BLOB_MAX_FILES = '1';
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'wdocs://file/a/one.pdf',
          mimeType: 'application/pdf',
          blob: pdfBlob(),
        }),
        resourcePart({
          uri: 'wdocs://file/b/two.pdf',
          mimeType: 'application/pdf',
          blob: pdfBlob(),
        }),
      ]),
    ).toThrow(new RegExp(`maximum of 1`));
    expect(DEFAULT_MCP_RESOURCE_BLOB_MAX_FILES).toBeGreaterThan(0);
  });

  it('extracts png, jpeg and webp images and strips them from returned content', () => {
    const result = extractAndValidateResourceBlobs([
      { type: 'text', text: 'Made image img_1.' },
      resourcePart({
        uri: 'w-image://images/w-image-img_1.png',
        mimeType: 'image/png',
        blob: PNG.toString('base64'),
      }),
      resourcePart({
        uri: 'w-image://images/w-image-img_2.jpg',
        mimeType: 'image/jpeg',
        blob: JPEG.toString('base64'),
      }),
      resourcePart({
        uri: 'w-image://images/w-image-img_3.webp',
        mimeType: 'image/webp',
        blob: WEBP.toString('base64'),
      }),
    ]);

    expect(result.content).toEqual([{ type: 'text', text: 'Made image img_1.' }]);
    expect(result.resources.map((r) => [r.filename, r.mimeType])).toEqual([
      ['w-image-img_1.png', 'image/png'],
      ['w-image-img_2.jpg', 'image/jpeg'],
      ['w-image-img_3.webp', 'image/webp'],
    ]);
    expect(result.resources[0].buffer.equals(PNG)).toBe(true);
  });

  it('accepts a JPEG named with either .jpg or .jpeg, keeping its name', () => {
    const result = extractAndValidateResourceBlobs([
      resourcePart({
        uri: 'x://images/photo.jpeg',
        mimeType: 'image/jpeg',
        blob: JPEG.toString('base64'),
      }),
      resourcePart({
        uri: 'x://images/PHOTO.JPG',
        mimeType: 'image/jpeg',
        blob: JPEG.toString('base64'),
      }),
    ]);

    expect(result.resources.map((r) => r.filename)).toEqual(['photo.jpeg', 'PHOTO.JPG']);
  });

  it('still rejects .jpeg for a type other than JPEG', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'x://images/photo.jpeg',
          mimeType: 'image/png',
          blob: PNG.toString('base64'),
        }),
      ]),
    ).toThrow(/does not match MIME type/);
  });

  it('rejects images whose bytes do not match their MIME type', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'w-image://images/w-image-img_1.png',
          mimeType: 'image/png',
          blob: JPEG.toString('base64'),
        }),
      ]),
    ).toThrow(/not a valid PNG image/);
  });

  it('keeps rejecting image types it cannot check, such as svg', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'w-image://images/drawing.svg',
          mimeType: 'image/svg+xml',
          blob: Buffer.from('<svg/>').toString('base64'),
        }),
      ]),
    ).toThrow(/not allowed/);
  });

  it('rejects invalid PDF signatures', () => {
    expect(() =>
      extractAndValidateResourceBlobs([
        resourcePart({
          uri: 'wdocs://file/a/report.pdf',
          mimeType: 'application/pdf',
          blob: Buffer.from('not-a-pdf').toString('base64'),
        }),
      ]),
    ).toThrow(/not a valid PDF/);
  });

  describe('e-mail messages', () => {
    it('accepts a message sent as message/rfc822 and names it .eml', () => {
      const result = extractAndValidateResourceBlobs([
        resourcePart({ uri: 'file:///download', mimeType: 'message/rfc822', blob: emailBlob() }),
      ]);
      expect(result.resources[0]).toMatchObject({
        filename: 'download.eml',
        mimeType: 'message/rfc822',
      });
    });

    it('recognizes an attached message sent with a generic type under its subject', () => {
      const result = extractAndValidateResourceBlobs([
        resourcePart({
          uri: `file:///${encodeURIComponent('Re: Relatório v2.1')}`,
          mimeType: 'application/octet-stream',
          blob: emailBlob(),
        }),
      ]);
      expect(result.resources[0]).toMatchObject({
        filename: 'Re: Relatório v2.1.eml',
        mimeType: 'message/rfc822',
      });
    });

    it('recognizes a message labeled text/plain when the name is not a text file', () => {
      const result = extractAndValidateResourceBlobs([
        resourcePart({ uri: 'file:///Proposta', mimeType: 'text/plain', blob: emailBlob() }),
      ]);
      expect(result.resources[0].mimeType).toBe('message/rfc822');
    });

    it('keeps a .txt file as text even when its lines look like mail', () => {
      const result = extractAndValidateResourceBlobs([
        resourcePart({ uri: 'file:///notas.txt', mimeType: 'text/plain', blob: emailBlob() }),
      ]);
      expect(result.resources[0]).toMatchObject({ filename: 'notas.txt', mimeType: 'text/plain' });
    });

    it('folds the dots of a subject so the name passes the path check', () => {
      const result = extractAndValidateResourceBlobs([
        resourcePart({
          uri: `file:///${encodeURIComponent('Aguardo resposta...')}`,
          mimeType: 'application/octet-stream',
          blob: emailBlob(),
        }),
      ]);
      expect(result.resources[0].filename).toBe('Aguardo resposta.eml');
    });

    it('rejects message/rfc822 whose bytes are not a message', () => {
      expect(() =>
        extractAndValidateResourceBlobs([
          resourcePart({ uri: 'file:///x.eml', mimeType: 'message/rfc822', blob: pdfBlob() }),
        ]),
      ).toThrow(/not a valid e-mail message/);
    });

    it('still rejects a generic file without a known extension that is not a message', () => {
      expect(() =>
        extractAndValidateResourceBlobs([
          resourcePart({
            uri: 'file:///download',
            mimeType: 'application/octet-stream',
            blob: emailBlob('Subject: only a subject\r\n\r\nbody'),
          }),
        ]),
      ).toThrow(MCPResourceBlobError);
    });

    it('tells a message from other text by its header block', () => {
      expect(looksLikeEmail(Buffer.from(EMAIL))).toBe(true);
      expect(looksLikeEmail(Buffer.from('From: a@b.pt\r\n\r\nno other header'))).toBe(false);
      expect(looksLikeEmail(Buffer.from('Hello\r\nFrom: a@b.pt\r\nDate: x\r\n\r\n'))).toBe(false);
      expect(looksLikeEmail(Buffer.from(' From: a@b.pt\r\nDate: x\r\n\r\n'))).toBe(false);
      expect(looksLikeEmail(Buffer.from('From: a@b.pt\r\nDate: x'))).toBe(false);
      expect(looksLikeEmail(Buffer.concat([Buffer.from(EMAIL), Buffer.from([0])]))).toBe(true);
      expect(looksLikeEmail(Buffer.from([0x46, 0x72, 0x00]))).toBe(false);
    });
  });
});
