import { join } from 'path';
import { EventEmitter } from 'events';
import { readdirSync, writeFileSync } from 'fs';
import type { ScannedPdfConfig } from './scanned';
import {
  MAX_PAGE_PIXELS,
  detectLanguage,
  getScannedPdfConfig,
  meanConfidence,
  parsePageCount,
  readScannedPdf,
} from './scanned';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), debug: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

type FakeRun = {
  stdout?: string;
  code?: number;
  hang?: boolean;
  /** Called with the work folder, before the process ends. */
  effect?: (cwd: string) => void;
};

const mockSpawn = jest.fn();
jest.mock('child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

function fakeProcess(run: FakeRun, cwd: string) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: jest.Mock;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = jest.fn(() => child.emit('close', null));
  setImmediate(() => {
    if (run.hang) {
      return;
    }
    run.effect?.(cwd);
    if (run.stdout) {
      child.stdout.emit('data', Buffer.from(run.stdout));
    }
    child.emit('close', run.code ?? 0);
  });
  return child;
}

/** What `pdfinfo -f 1 -l <last>` prints: the page count and the size of each page asked for. */
function pdfinfoOutput(args: string[], sizes: Array<[number, number]>): string {
  const last = Math.min(Number(args[args.indexOf('-l') + 1]), sizes.length);
  const lines = ['Title: x', `Pages:          ${sizes.length}`];
  for (let page = 1; page <= last; page++) {
    const [width, height] = sizes[page - 1];
    lines.push(`Page ${String(page).padStart(4)} size: ${width} x ${height} pts`);
    lines.push(`Page ${String(page).padStart(4)} rot:   0`);
  }
  return `${lines.join('\n')}\n`;
}

/** `pdftoppm -singlefile` writes one image, named after its last argument. */
function renderPage(args: string[]): FakeRun {
  return { effect: (cwd) => writeFileSync(join(cwd, `${args[args.length - 1]}.png`), 'png') };
}

const A4: [number, number] = [595.3, 841.9];

/** Answers each tool the way poppler and Tesseract would, with the given number of pages. */
function scriptTools(totalPages: number, overrides: Partial<Record<string, FakeRun>> = {}) {
  mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
    if (overrides[command]) {
      return fakeProcess(overrides[command] as FakeRun, options.cwd);
    }
    if (command === 'pdfinfo') {
      const sizes = Array.from({ length: totalPages }, () => A4);
      return fakeProcess({ stdout: pdfinfoOutput(args, sizes) }, options.cwd);
    }
    if (command === 'pdftoppm') {
      return fakeProcess(renderPage(args), options.cwd);
    }
    if (command === 'tesseract') {
      return fakeProcess({ stdout: `Text of ${args[0]}\n` }, options.cwd);
    }
    return fakeProcess({ code: 127 }, options.cwd);
  });
}

const config: ScannedPdfConfig = {
  languages: ['por+eng'],
  maxPages: 50,
  timeoutMs: 5000,
  concurrency: 2,
  dpi: 300,
};

describe('getScannedPdfConfig', () => {
  it('is off unless PDF_OCR_FALLBACK is tesseract', () => {
    expect(getScannedPdfConfig({})).toBeNull();
    expect(getScannedPdfConfig({ PDF_OCR_FALLBACK: 'mistral' })).toBeNull();
  });

  it('reads the languages, page limit and time limit', () => {
    expect(
      getScannedPdfConfig({
        PDF_OCR_FALLBACK: 'Tesseract',
        PDF_OCR_LANGUAGES: 'por, fra,eng,por',
        PDF_OCR_MAX_PAGES: '10',
        PDF_OCR_TIMEOUT_MS: '30000',
        PDF_OCR_CONCURRENCY: '4',
      }),
    ).toEqual({
      languages: ['por', 'fra', 'eng'],
      maxPages: 10,
      timeoutMs: 30000,
      concurrency: 4,
      dpi: 300,
    });
    expect(
      getScannedPdfConfig({ PDF_OCR_FALLBACK: 'tesseract', PDF_OCR_LANGUAGES: 'por+eng' })
        ?.languages,
    ).toEqual(['por+eng']);
  });

  it('falls back to safe values for anything malformed', () => {
    expect(
      getScannedPdfConfig({
        PDF_OCR_FALLBACK: 'tesseract',
        PDF_OCR_LANGUAGES: 'por; rm -rf /',
        PDF_OCR_MAX_PAGES: '-3',
        PDF_OCR_TIMEOUT_MS: 'soon',
        PDF_OCR_CONCURRENCY: '0',
      }),
    ).toEqual({ languages: ['eng'], maxPages: 50, timeoutMs: 120000, concurrency: 2, dpi: 300 });
    expect(
      getScannedPdfConfig({ PDF_OCR_FALLBACK: 'tesseract', PDF_OCR_LANGUAGES: 'por,../x,fra' })
        ?.languages,
    ).toEqual(['por', 'fra']);
  });
});

describe('meanConfidence', () => {
  const header =
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
  it('weights each word by its length and skips layout rows', () => {
    const tsv = [
      header,
      '1\t1\t0\t0\t0\t0\t0\t0\t10\t10\t-1\t',
      '5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t90\tconteúdo',
      '5\t1\t1\t1\t1\t2\t0\t0\t10\t10\t30\t|',
    ].join('\n');
    expect(meanConfidence(tsv)).toBeCloseTo((90 * 8 + 30) / 9);
  });

  it('is 0 when nothing was read', () => {
    expect(meanConfidence(header)).toBe(0);
  });
});

describe('detectLanguage', () => {
  const languages = ['por', 'fra', 'eng', 'spa'];

  it('tells Portuguese, Spanish, French and English apart, even with misread accents', () => {
    expect(
      detectLanguage('Essa sequéncia é o próprio arquivo codificado, náo as palavras', languages),
    ).toBe('por');
    expect(
      detectLanguage('Cada persona pertenece a la empresa de su dominio de correo', languages),
    ).toBe('spa');
    expect(
      detectLanguage('Un domaine appartient à une seule entreprise et les clés', languages),
    ).toBe('fra');
    expect(
      detectLanguage('Each person belongs to the company of their e-mail domain', languages),
    ).toBe('eng');
  });

  it('keeps the first language when no common word is found', () => {
    expect(detectLanguage('12 345 USD 2026', languages)).toBe('por');
  });

  it('gives no answer when a language has no word list', () => {
    expect(detectLanguage('anything', ['por', 'jpn'])).toBeNull();
  });
});

describe('parsePageCount', () => {
  it('reads the page count from pdfinfo', () => {
    expect(parsePageCount('Producer: x\nPages:           12\nEncrypted: no\n')).toBe(12);
    expect(parsePageCount('nothing here')).toBe(0);
  });
});

describe('readScannedPdf', () => {
  beforeEach(() => mockSpawn.mockReset());

  it('reads nothing and runs nothing when OCR is off', async () => {
    await expect(readScannedPdf('/files/scan.pdf', null)).resolves.toBe('');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('reads every page in order', async () => {
    scriptTools(3);
    const text = await readScannedPdf('/files/scan.pdf', config);
    expect(text).toBe('Text of page-1.png\n\nText of page-2.png\n\nText of page-3.png');
    const tesseractCalls = mockSpawn.mock.calls.filter(([command]) => command === 'tesseract');
    expect(tesseractCalls).toHaveLength(3);
    expect(tesseractCalls[0][1]).toEqual(['page-1.png', 'stdout', '-l', 'por+eng', '--psm', '3']);
  });

  it('reads the file in the language whose common words fill the first page', async () => {
    scriptTools(3);
    const scripted = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'tesseract' && args[0] === 'page-1.png' && args.includes('por')) {
        return fakeProcess(
          { stdout: "Chaque personne appartient à l'entreprise de son domaine et les clés.\n" },
          options.cwd,
        );
      }
      return scripted(command, args, options);
    });

    const text = await readScannedPdf('/files/scan.pdf', {
      ...config,
      languages: ['por', 'fra', 'eng', 'spa'],
    });

    expect(text).toBe('Text of page-1.png\n\nText of page-2.png\n\nText of page-3.png');
    const calls = mockSpawn.mock.calls
      .filter(([command]) => command === 'tesseract')
      .map(([, args]) => `${args[0]} ${args[args.indexOf('-l') + 1]}`);
    expect(calls).toEqual(['page-1.png por', 'page-1.png fra', 'page-2.png fra', 'page-3.png fra']);
  });

  it('keeps the first reading when the first language is the one picked', async () => {
    scriptTools(2);
    const scripted = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'tesseract' && args[0] === 'page-1.png') {
        return fakeProcess(
          { stdout: 'O conector entrega o arquivo inteiro, não as palavras que estão nele.\n' },
          options.cwd,
        );
      }
      return scripted(command, args, options);
    });

    const text = await readScannedPdf('/files/scan.pdf', {
      ...config,
      languages: ['por', 'fra', 'eng', 'spa'],
    });

    expect(text).toBe(
      'O conector entrega o arquivo inteiro, não as palavras que estão nele.\n\nText of page-2.png',
    );
    expect(mockSpawn.mock.calls.filter(([command]) => command === 'tesseract')).toHaveLength(2);
  });

  it('falls back to Tesseract confidence when a language has no word list', async () => {
    const confidence: Record<string, number> = { por: 89, jpn: 91 };
    scriptTools(3);
    const scripted = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'tesseract' && args.includes('tsv')) {
        const language = args[args.indexOf('-l') + 1];
        return fakeProcess(
          {
            effect: (cwd) => {
              writeFileSync(join(cwd, `${args[1]}.txt`), `First page in ${language}\n`);
              writeFileSync(
                join(cwd, `${args[1]}.tsv`),
                `header\n5\t1\t1\t1\t1\t1\t0\t0\t1\t1\t${confidence[language]}\tword`,
              );
            },
          },
          options.cwd,
        );
      }
      return scripted(command, args, options);
    });

    const text = await readScannedPdf('/files/scan.pdf', { ...config, languages: ['por', 'jpn'] });

    expect(text).toBe('First page in jpn\n\nText of page-2.png\n\nText of page-3.png');
    const laterPages = mockSpawn.mock.calls.filter(
      ([command, args]) => command === 'tesseract' && args[1] === 'stdout',
    );
    expect(laterPages.map(([, args]) => args[args.indexOf('-l') + 1])).toEqual(['jpn', 'jpn']);
  });

  it('runs each tool with a stripped environment in its own work folder', async () => {
    scriptTools(1);
    await readScannedPdf('/files/scan.pdf', config);
    const [, , options] = mockSpawn.mock.calls[0];
    expect(Object.keys(options.env).sort()).toEqual(['HOME', 'OMP_THREAD_LIMIT', 'PATH', 'TMPDIR']);
    expect(options.env.HOME).toBe(options.cwd);
    expect(options.cwd).toContain('pdf-ocr-');
  });

  it('says so when only the first pages were read', async () => {
    scriptTools(120);
    const text = await readScannedPdf('/files/scan.pdf', { ...config, maxPages: 2 });
    expect(text).toBe(
      'Text of page-1.png\n\nText of page-2.png\n\n' +
        '[OCR read only the first 2 of 120 pages; the rest of this file was not read.]',
    );
  });

  it('keeps what it read and says so when the time runs out', async () => {
    let calls = 0;
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'pdfinfo') {
        return fakeProcess({ stdout: pdfinfoOutput(args, [A4, A4]) }, options.cwd);
      }
      if (command === 'pdftoppm') {
        return fakeProcess(renderPage(args), options.cwd);
      }
      calls += 1;
      return fakeProcess(calls === 1 ? { stdout: 'First page' } : { hang: true }, options.cwd);
    });
    const text = await readScannedPdf('/files/scan.pdf', { ...config, timeoutMs: 300 });
    expect(text).toBe(
      'First page\n\n[OCR stopped at the time limit after 1 of 2 pages; the rest of this file was not read.]',
    );
  });

  it('renders one page at a time and removes each image once it is read', async () => {
    const seen: string[][] = [];
    scriptTools(3);
    const scripted = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'tesseract') {
        seen.push(readdirSync(options.cwd).filter((name) => name.endsWith('.png')));
      }
      return scripted(command, args, options);
    });

    const text = await readScannedPdf('/files/scan.pdf', config);

    expect(text).toBe('Text of page-1.png\n\nText of page-2.png\n\nText of page-3.png');
    expect(seen).toEqual([['page-1.png'], ['page-2.png'], ['page-3.png']]);
    const renders = mockSpawn.mock.calls.filter(([command]) => command === 'pdftoppm');
    expect(renders.map(([, args]) => args)).toEqual(
      [1, 2, 3].map((page) => [
        '-r',
        '300',
        '-gray',
        '-png',
        '-f',
        String(page),
        '-l',
        String(page),
        '-singlefile',
        '/files/scan.pdf',
        `page-${page}`,
      ]),
    );
    const info = mockSpawn.mock.calls.filter(([command]) => command === 'pdfinfo');
    expect(info.map(([, args]) => args)).toEqual([['-f', '1', '-l', '50', '/files/scan.pdf']]);
  });

  it('lowers the resolution of a page too large to render at full resolution', async () => {
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'pdfinfo') {
        return fakeProcess({ stdout: pdfinfoOutput(args, [A4, [7200, 3600]]) }, options.cwd);
      }
      if (command === 'pdftoppm') {
        return fakeProcess(renderPage(args), options.cwd);
      }
      return fakeProcess({ stdout: `Text of ${args[0]}` }, options.cwd);
    });

    await readScannedPdf('/files/scan.pdf', config);

    const resolutions = mockSpawn.mock.calls
      .filter(([command]) => command === 'pdftoppm')
      .map(([, args]) => Number(args[args.indexOf('-r') + 1]));
    expect(resolutions[0]).toBe(300);
    expect(resolutions[1]).toBeLessThan(300);
    const [width, height] = [(7200 / 72) * resolutions[1], (3600 / 72) * resolutions[1]];
    expect(width * height).toBeLessThanOrEqual(MAX_PAGE_PIXELS);
    expect(width * height).toBeGreaterThan(MAX_PAGE_PIXELS * 0.9);
  });

  it('reads no more files at once than the limit, and the next one waits its turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    scriptTools(1);
    const scripted = mockSpawn.getMockImplementation()!;
    let held = false;
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'tesseract' && !held) {
        held = true;
        const child = fakeProcess({ hang: true }, options.cwd);
        gate.then(() => {
          child.stdout.emit('data', Buffer.from('First file'));
          child.emit('close', 0);
        });
        return child;
      }
      return scripted(command, args, options);
    });
    const one = { ...config, concurrency: 1 };

    const first = readScannedPdf('/files/a.pdf', one);
    const second = readScannedPdf('/files/b.pdf', one);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockSpawn.mock.calls.filter(([command]) => command === 'pdfinfo')).toHaveLength(1);

    release();
    await expect(first).resolves.toBe('First file');
    await expect(second).resolves.toBe('Text of page-1.png');
  });

  it('says so when its turn does not come within the time limit', async () => {
    mockSpawn.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
      if (command === 'pdfinfo') {
        return fakeProcess({ hang: true }, options.cwd);
      }
      return fakeProcess({ code: 1 }, options.cwd);
    });
    const one = { ...config, concurrency: 1 };

    const first = readScannedPdf('/files/a.pdf', { ...one, timeoutMs: 300 });
    const second = await readScannedPdf('/files/b.pdf', { ...one, timeoutMs: 100 });

    expect(second).toBe(
      '[OCR did not run: other files were being read until the time limit; this file was not read.]',
    );
    expect(mockSpawn.mock.calls.filter(([command]) => command === 'pdfinfo')).toHaveLength(1);
    await expect(first).resolves.toBe('');
  });

  it('gives no text when a tool is missing or fails', async () => {
    scriptTools(2, { tesseract: { code: 1 } });
    await expect(readScannedPdf('/files/scan.pdf', config)).resolves.toBe('');
  });

  it('gives no text when the pages hold no words', async () => {
    scriptTools(2, { tesseract: { stdout: '  \n' } });
    await expect(readScannedPdf('/files/scan.pdf', config)).resolves.toBe('');
  });
});
