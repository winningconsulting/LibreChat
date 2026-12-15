const {
  readEmailText,
  htmlToText,
  LATIN1_ENTITIES,
  MAX_EMAIL_ATTACHMENTS,
  EMAIL_READ_TIMEOUT_MS,
} = require('./readEmailText');

const CRLF = '\r\n';

function part({ type, name, body, inlineId }) {
  const headers = [`Content-Type: ${type}${name ? `; name="${name}"` : ''}`];
  if (inlineId) {
    headers.push(`Content-ID: <${inlineId}>`, 'Content-Disposition: inline');
  } else if (name) {
    headers.push(`Content-Disposition: attachment; filename="${name}"`);
  }
  if (Buffer.isBuffer(body)) {
    headers.push('Content-Transfer-Encoding: base64');
    return [...headers, '', body.toString('base64')].join(CRLF);
  }
  return [...headers, '', body].join(CRLF);
}

function message({ headers, parts, boundary = 'b1', related }) {
  const head = [
    'From: Sender <sender@example.com>',
    'To: Recipient <recipient@example.com>',
    'Cc: Team <team@example.com>',
    'Date: Mon, 14 Dec 2026 15:10:00 +0000',
    'Subject: Pedido de proposta',
    'MIME-Version: 1.0',
    ...(headers ?? []),
    `Content-Type: multipart/${related ? 'related' : 'mixed'}; boundary="${boundary}"`,
  ];
  const body = parts.map((p) => `--${boundary}${CRLF}${p}`).join(CRLF) + `${CRLF}--${boundary}--`;
  return Buffer.from([...head, '', body].join(CRLF));
}

const TEXT = part({ type: 'text/plain; charset=utf-8', body: 'O texto do anexo é lido.' });
const PDF = part({ type: 'application/pdf', name: 'Proposta.pdf', body: Buffer.from('%PDF-1.4') });

describe('readEmailText', () => {
  it('reads the headers, the body and each attachment', async () => {
    const readAttachment = jest.fn(async ({ filename, mimeType, content }) => {
      expect(filename).toBe('Proposta.pdf');
      expect(mimeType).toBe('application/pdf');
      expect(content.toString()).toBe('%PDF-1.4');
      return 'Texto da proposta';
    });

    const text = await readEmailText(message({ parts: [TEXT, PDF] }), { readAttachment });

    expect(text).toBe(
      [
        'From: Sender <sender@example.com>',
        'To: Recipient <recipient@example.com>',
        'Cc: Team <team@example.com>',
        'Date: 2026-12-14T15:10:00.000Z',
        'Subject: Pedido de proposta',
        'Attachments: Proposta.pdf',
        '',
        'O texto do anexo é lido.',
        '',
        '--- Attachment "Proposta.pdf" ---',
        'Texto da proposta',
      ].join('\n'),
    );
  });

  it('turns an HTML-only body into text', async () => {
    const html = part({
      type: 'text/html; charset=utf-8',
      body: '<html><head><style>p{}</style></head><body><p>Ol&aacute;&nbsp;equipa</p><p>Segue o relat&#243;rio.<br>Obrigado</p><script>x()</script></body></html>',
    });
    const text = await readEmailText(message({ parts: [html] }), { readAttachment: jest.fn() });
    expect(text.endsWith('Olá equipa\nSegue o relatório.\nObrigado')).toBe(true);
  });

  it('opens a message attached inside the message, with its own attachments', async () => {
    const inner = message({ boundary: 'b2', parts: [TEXT, PDF] }).toString();
    const outer = message({
      parts: [
        part({ type: 'text/plain', body: 'Reencaminho o e-mail abaixo.' }),
        part({ type: 'message/rfc822', name: 'Pedido.eml', body: inner }),
      ],
    });
    const readAttachment = jest.fn(async () => 'Texto da proposta');

    const text = await readEmailText(outer, { readAttachment });

    expect(text).toContain('--- Attachment "Pedido.eml" ---\nFrom: Sender <sender@example.com>');
    expect(text).toContain('--- Attachment "Proposta.pdf" ---\nTexto da proposta');
    expect(readAttachment).toHaveBeenCalledTimes(1);
  });

  it('names an attached message without a file name after its subject', async () => {
    const inner = message({
      boundary: 'b2',
      headers: ['Subject: Empresas do grupo'],
      parts: [TEXT],
    })
      .toString()
      .replace('Subject: Pedido de proposta\r\n', '');
    const outer = message({
      parts: [TEXT, part({ type: 'message/rfc822', body: inner })],
    });

    const text = await readEmailText(outer, { readAttachment: jest.fn() });

    expect(text).toContain('Attachments: Empresas do grupo.eml\n');
    expect(text).toContain('--- Attachment "Empresas do grupo.eml" ---\nFrom: Sender');
  });

  it('stops opening attached messages three levels down', async () => {
    let raw = message({ boundary: 'b9', parts: [TEXT] }).toString();
    for (let level = 8; level >= 5; level -= 1) {
      raw = message({
        boundary: `b${level}`,
        parts: [TEXT, part({ type: 'message/rfc822', name: `n${level}.eml`, body: raw })],
      }).toString();
    }
    const text = await readEmailText(Buffer.from(raw), { readAttachment: jest.fn() });
    expect(text).toContain('(Not opened: messages are opened 3 levels deep.)');
    expect(text.match(/^From: /gm)).toHaveLength(3);
  });

  it('names images, leaves out inline body images and does not read either', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const raw = message({
      parts: [
        TEXT,
        part({ type: 'image/png', name: 'logo.png', body: png, inlineId: 'logo' }),
        part({ type: 'image/png', name: 'Grafico.png', body: png }),
      ],
      related: true,
    });
    const readAttachment = jest.fn();
    const text = await readEmailText(raw, { readAttachment });
    expect(text).toContain('Attachments: Grafico.png\n');
    expect(text).toContain('--- Attachment "Grafico.png" ---\n(An image: its text is not read.)');
    expect(text).not.toContain('logo.png');
    expect(readAttachment).not.toHaveBeenCalled();
  });

  it('reads a generic attachment by the type its name gives', async () => {
    const raw = message({
      parts: [
        TEXT,
        part({ type: 'application/octet-stream', name: 'Notas.docx', body: Buffer.from('PK') }),
      ],
    });
    const readAttachment = jest.fn(async () => 'Notas');
    await readEmailText(raw, { readAttachment });
    expect(readAttachment.mock.calls[0][0].mimeType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });

  it('says so when an attachment cannot be read or has no text', async () => {
    const raw = message({
      parts: [TEXT, PDF, part({ type: 'text/csv', name: 'vazio.csv', body: ' ' })],
    });
    const readAttachment = jest
      .fn()
      .mockRejectedValueOnce(new Error('file type is not supported'))
      .mockResolvedValueOnce('   ');
    const text = await readEmailText(raw, { readAttachment });
    expect(text).toContain(
      '--- Attachment "Proposta.pdf" ---\n(Its text could not be read: file type is not supported.)',
    );
    expect(text).toContain('--- Attachment "vazio.csv" ---\n(No text was found in it.)');
  });

  it(`reads only the first ${MAX_EMAIL_ATTACHMENTS} attachments`, async () => {
    const parts = [TEXT];
    for (let i = 1; i <= MAX_EMAIL_ATTACHMENTS + 2; i += 1) {
      parts.push(part({ type: 'text/plain', name: `f${i}.txt`, body: `ficheiro ${i}` }));
    }
    const readAttachment = jest.fn(async ({ content }) => content.toString());
    const text = await readEmailText(message({ parts }), { readAttachment });
    expect(readAttachment).toHaveBeenCalledTimes(MAX_EMAIL_ATTACHMENTS);
    expect(text).toContain(
      `--- Attachment "f${MAX_EMAIL_ATTACHMENTS + 1}.txt" ---\n(Not read: only the first`,
    );
  });

  it('stops reading attachments once the time for the message runs out', async () => {
    const raw = message({
      parts: [
        TEXT,
        part({
          type: 'message/rfc822',
          name: 'Encaminhado.eml',
          body: message({
            boundary: 'b2',
            parts: [TEXT, part({ type: 'text/plain', name: 'dentro.txt', body: 'dentro' })],
          }).toString(),
        }),
        part({ type: 'text/plain', name: 'depois.txt', body: 'depois' }),
      ],
    });
    const readAttachment = jest.fn(async ({ content }) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return content.toString();
    });

    const text = await readEmailText(raw, { readAttachment, timeoutMs: 50 });

    expect(readAttachment).toHaveBeenCalledTimes(1);
    expect(text).toContain('--- Attachment "dentro.txt" ---\ndentro');
    expect(text).toContain(
      '--- Attachment "depois.txt" ---\n(Not read: the time to read this message ran out.)',
    );
  });

  it('gives each message five minutes by default', () => {
    expect(EMAIL_READ_TIMEOUT_MS).toBe(300000);
  });

  it('keeps line breaks and control characters out of names', async () => {
    const raw = message({
      parts: [
        TEXT,
        part({ type: 'application/pdf', name: 'a\u202eb.pdf', body: Buffer.from('%PDF') }),
      ],
    });
    const text = await readEmailText(raw, { readAttachment: async () => 'x' });
    expect(text).toContain('--- Attachment "a b.pdf" ---');
  });
});

describe('htmlToText', () => {
  it('decodes numeric entities and drops tags', () => {
    expect(htmlToText('<td>A&#x26;B</td><td>&lt;C&gt;</td>')).toBe('A&B <C>');
  });

  it('keeps the lines of block elements and the cells of a row apart', () => {
    expect(
      htmlToText('<p>Um</p><p>Dois<br>Tr\u00eas</p><table><tr><td>A</td><td>B</td></tr></table>'),
    ).toBe('Um\nDois\nTr\u00eas\nA B');
  });

  it('drops scripts, styles, the head and comments, closed or not', () => {
    expect(
      htmlToText('<head><title>T</title></head><style>p{}</style>Ol\u00e1<!-- a > b -->!'),
    ).toBe('Ol\u00e1!');
    expect(htmlToText('Ol\u00e1<SCRIPT type="x">alert(1)</Script >!')).toBe('Ol\u00e1!');
    expect(htmlToText('Ol\u00e1<script>alert(1)')).toBe('Ol\u00e1');
    expect(htmlToText('Ol\u00e1<!-- sem fim')).toBe('Ol\u00e1');
  });

  it('keeps a "<" that does not open a tag as text', () => {
    expect(htmlToText('1 < 2 e 3 > 2')).toBe('1 < 2 e 3 > 2');
    expect(htmlToText('a <b c')).toBe('a <b c');
  });

  it('takes linear time on malformed HTML', () => {
    const inputs = [
      '<script>'.repeat(40000),
      '<a'.repeat(100000),
      '<td'.repeat(100000),
      '</script'.repeat(40000),
      '<!--'.repeat(100000),
    ];
    for (const html of inputs) {
      const started = Date.now();
      htmlToText(html);
      expect(Date.now() - started).toBeLessThan(500);
    }
  });

  it('decodes the Latin-1 names, case included, and leaves unknown ones', () => {
    expect(LATIN1_ENTITIES).toHaveLength(96);
    expect(htmlToText('&Ccedil;&atilde;o &eacute; &yuml; &euro;5 &bogus;')).toBe(
      '\u00c7\u00e3o \u00e9 \u00ff \u20ac5 &bogus;',
    );
  });
});
