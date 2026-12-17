import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { logger } from '@librechat/data-schemas';
import { mkdtemp, readFile, rm } from 'fs/promises';

/**
 * Local OCR for PDFs whose pages are only images, such as scanned documents.
 *
 * Off unless `PDF_OCR_FALLBACK=tesseract`. The document parser calls it only when a PDF gives no
 * text, so PDFs that already carry text never pay for OCR. Nothing leaves the server: pages are
 * rendered with poppler (`pdfinfo`, `pdftoppm`) and read with `tesseract`, which must be
 * installed in the image.
 *
 * Settings:
 * - `PDF_OCR_LANGUAGES`: the languages a document may be in, separated by commas (default `eng`),
 *   e.g. `por,fra,eng,spa`. With more than one, the file is read in one of them, picked on the
 *   first page: reading in several languages at once swaps accents between them. The first page
 *   is read in the first language and the pick is the language whose common words fill most of
 *   that text (see `LANGUAGE_WORDS`). When a language has no word list, the pick falls back to
 *   the language Tesseract is most confident in, reading the page once per language. An entry
 *   may join languages with `+` to read them together.
 * - `PDF_OCR_MAX_PAGES`: pages read at most (default 50).
 * - `PDF_OCR_TIMEOUT_MS`: time for the whole file (default 120000). A file that waits that long
 *   for its turn is not read.
 * - `PDF_OCR_CONCURRENCY`: files read at the same time by this server (default 2); the others
 *   wait their turn.
 *
 * Pages are rendered and read one at a time, and each image is deleted once read. A page too
 * large for `dpi` is rendered at a lower resolution, so no image passes `MAX_PAGE_PIXELS`.
 */

export interface ScannedPdfConfig {
  /** Candidate Tesseract languages; the document is read in the one that fits it best. */
  languages: string[];
  maxPages: number;
  timeoutMs: number;
  /** Files read at the same time by this server; the others wait their turn. */
  concurrency: number;
  dpi: number;
}

const DEFAULT_LANGUAGES = 'eng';
const DEFAULT_MAX_PAGES = 50;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONCURRENCY = 2;
const RENDER_DPI = 300;
/** Most pixels in one page image: an A3 page at 300 dpi fits. */
export const MAX_PAGE_PIXELS = 20_000_000;
const MAX_PAGE_TEXT_BYTES = 1024 * 1024;
const LANGUAGES_PATTERN = /^[a-z_]+(\+[a-z_]+)*$/i;

function positiveInteger(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Reads the OCR settings, or `null` when OCR of scanned PDFs is off. */
export function getScannedPdfConfig(env: NodeJS.ProcessEnv = process.env): ScannedPdfConfig | null {
  if ((env.PDF_OCR_FALLBACK ?? '').trim().toLowerCase() !== 'tesseract') {
    return null;
  }
  const languages = (env.PDF_OCR_LANGUAGES ?? '')
    .split(',')
    .map((language) => language.trim())
    .filter((language) => LANGUAGES_PATTERN.test(language));
  return {
    languages: languages.length > 0 ? [...new Set(languages)] : [DEFAULT_LANGUAGES],
    maxPages: positiveInteger(env.PDF_OCR_MAX_PAGES, DEFAULT_MAX_PAGES),
    timeoutMs: positiveInteger(env.PDF_OCR_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    concurrency: positiveInteger(env.PDF_OCR_CONCURRENCY, DEFAULT_CONCURRENCY),
    dpi: RENDER_DPI,
  };
}

class OcrTimeoutError extends Error {
  constructor(command: string) {
    super(`${command} passed the OCR time limit`);
    this.name = 'OcrTimeoutError';
  }
}

/**
 * Runs one tool with a stripped environment in the work folder, so it reads nothing of the
 * server's own settings, and kills it at the deadline.
 */
function run(command: string, args: string[], workDir: string, deadline: number): Promise<string> {
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) {
    return Promise.reject(new OcrTimeoutError(command));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: workDir,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: workDir,
        TMPDIR: workDir,
        OMP_THREAD_LIMIT: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const finish = (error: Error | null, output?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(output ?? '');
      }
    };
    const timer = setTimeout(() => {
      finish(new OcrTimeoutError(command));
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PAGE_TEXT_BYTES) {
        finish(new Error(`${command} wrote more than ${MAX_PAGE_TEXT_BYTES} bytes`));
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) {
        finish(null, Buffer.concat(chunks).toString('utf8'));
      } else {
        finish(new Error(`${command} exited with code ${code}: ${stderr.trim()}`));
      }
    });
  });
}

/**
 * How sure Tesseract is of a page, from its TSV output: the mean word confidence, weighted by
 * word length so stray marks count for little. 0 when no word was read.
 */
export function meanConfidence(tsv: string): number {
  let weighted = 0;
  let characters = 0;
  for (const line of tsv.split('\n').slice(1)) {
    const columns = line.split('\t');
    const confidence = Number(columns[10]);
    const word = (columns[11] ?? '').trim();
    if (!word || !Number.isFinite(confidence) || confidence < 0) {
      continue;
    }
    weighted += confidence * word.length;
    characters += word.length;
  }
  return characters > 0 ? weighted / characters : 0;
}

/**
 * Short, common words that tell a language apart from the others listed, without accents
 * (text is compared with its accents removed, since OCR in another language misreads them).
 * Words two of these languages share, such as `de`, `la`, `que` or `en`, are left out.
 */
export const LANGUAGE_WORDS: Readonly<Record<string, ReadonlySet<string>>> = Object.fromEntries(
  Object.entries({
    por: 'um uma uns umas os ao aos da das do dos na nas nos com pelo pela pelos pelas nao essa esse isso ele ela tem sao mais foi seu sua',
    spa: 'el los las una unos unas y del al con su sus lo pero muy hay son esta eso ese tiene',
    fra: 'le les des une et est du au aux pas ce cette qui dans sur avec elle sont ne vous nous leur',
    eng: 'the and of to is in for with that by it are this from be an was not you which',
    deu: 'der die das und ist nicht ein eine mit von zu den dem auf fur sich auch werden wird',
    ita: 'gli della delle degli che non nel nella questo questa anche sono',
    nld: 'het een van dat niet met voor zijn ook aan wordt worden naar bij',
  }).map(([language, words]) => [language, new Set(words.split(' '))]),
);

function foldAccents(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '');
}

/**
 * The language whose common words make up the largest share of the text, among `languages`.
 * Ties and a text without any of those words keep the earlier language. `null` when one of the
 * languages has no word list, so the caller decides another way.
 */
export function detectLanguage(text: string, languages: string[]): string | null {
  if (!languages.every((language) => LANGUAGE_WORDS[language])) {
    return null;
  }
  const words = foldAccents(text).match(/[a-z]+/g) ?? [];
  let best = languages[0];
  let bestHits = 0;
  for (const language of languages) {
    const list = LANGUAGE_WORDS[language];
    const hits = words.reduce((count, word) => count + (list.has(word) ? 1 : 0), 0);
    if (hits > bestHits) {
      best = language;
      bestHits = hits;
    }
  }
  return best;
}

/**
 * Reads the first page in each candidate language and keeps the one Tesseract is most confident
 * in, with that page's text, so the page is not read again. Used when a language has no word
 * list for `detectLanguage`.
 */
async function pickLanguageByConfidence(
  image: string,
  languages: string[],
  workDir: string,
  deadline: number,
): Promise<{ language: string; text: string | null }> {
  let best: { language: string; text: string; confidence: number } | null = null;
  for (const [index, language] of languages.entries()) {
    const base = `pick-${index}`;
    await run(
      'tesseract',
      [image, base, '-l', language, '--psm', '3', 'txt', 'tsv'],
      workDir,
      deadline,
    );
    const [text, tsv] = await Promise.all([
      readFile(join(workDir, `${base}.txt`), 'utf8'),
      readFile(join(workDir, `${base}.tsv`), 'utf8'),
    ]);
    const confidence = meanConfidence(tsv);
    if (!best || confidence > best.confidence) {
      best = { language, text, confidence };
    }
  }
  return { language: best!.language, text: best!.text };
}

/**
 * Picks the language the file is read in, from its first page. With word lists for every
 * language, the page is read once in the first language and the language whose common words
 * fill it is kept; the page text is reused when that is the first language. Returns the page's
 * text when it was read in the picked language, so it is not read again.
 */
async function pickLanguage(
  image: string,
  languages: string[],
  workDir: string,
  deadline: number,
): Promise<{ language: string; text: string | null }> {
  if (languages.length === 1) {
    return { language: languages[0], text: null };
  }
  if (detectLanguage('', languages) == null) {
    return pickLanguageByConfidence(image, languages, workDir, deadline);
  }
  const first = await run(
    'tesseract',
    [image, 'stdout', '-l', languages[0], '--psm', '3'],
    workDir,
    deadline,
  );
  const language = detectLanguage(first, languages) ?? languages[0];
  return { language, text: language === languages[0] ? first : null };
}

/** Number of pages, from `pdfinfo`. */
export function parsePageCount(info: string): number {
  const match = /^Pages:\s+(\d+)/m.exec(info);
  return match ? Number(match[1]) : 0;
}

/** Width and height in points of each page `pdfinfo -f -l` describes, by page number. */
export function parsePageSizes(info: string): Map<number, [number, number]> {
  const sizes = new Map<number, [number, number]>();
  for (const match of info.matchAll(/^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/gm)) {
    sizes.set(Number(match[1]), [Number(match[2]), Number(match[3])]);
  }
  return sizes;
}

/** The resolution a page is rendered at: `dpi`, lowered so its image stays within `MAX_PAGE_PIXELS`. */
function pageResolution(size: [number, number] | undefined, dpi: number): number {
  const squareInches = size ? (size[0] / 72) * (size[1] / 72) : 0;
  if (!(squareInches > 0)) {
    return dpi;
  }
  return Math.max(1, Math.min(dpi, Math.floor(Math.sqrt(MAX_PAGE_PIXELS / squareInches))));
}

let filesBeingRead = 0;
const waitingForTurn: Array<() => void> = [];

/**
 * Waits for a turn to read a file, so that no more than `limit` files are read at once by this
 * server. Resolves to the function that ends the turn, or to `null` when no turn came within
 * `timeoutMs`.
 */
function takeTurn(limit: number, timeoutMs: number): Promise<(() => void) | null> {
  let ended = false;
  const endTurn = () => {
    if (ended) {
      return;
    }
    ended = true;
    filesBeingRead -= 1;
    waitingForTurn.shift()?.();
  };
  if (filesBeingRead < limit) {
    filesBeingRead += 1;
    return Promise.resolve(endTurn);
  }
  return new Promise((resolve) => {
    const start = () => {
      clearTimeout(timer);
      filesBeingRead += 1;
      resolve(endTurn);
    };
    const timer = setTimeout(() => {
      const index = waitingForTurn.indexOf(start);
      if (index !== -1) {
        waitingForTurn.splice(index, 1);
      }
      resolve(null);
    }, timeoutMs);
    waitingForTurn.push(start);
  });
}

/**
 * Reads the text of a PDF made of images with Tesseract. Returns an empty string when OCR is
 * off, when the tools are missing or when nothing could be read; the caller then reports that
 * the document has no text, as before.
 */
export async function readScannedPdf(
  filePath: string,
  config: ScannedPdfConfig | null = getScannedPdfConfig(),
): Promise<string> {
  if (!config) {
    return '';
  }
  const endTurn = await takeTurn(config.concurrency, config.timeoutMs);
  if (!endTurn) {
    return '[OCR did not run: other files were being read until the time limit; this file was not read.]';
  }
  try {
    return await readPages(filePath, config);
  } finally {
    endTurn();
  }
}

async function readPages(filePath: string, config: ScannedPdfConfig): Promise<string> {
  const deadline = Date.now() + config.timeoutMs;
  const workDir = await mkdtemp(join(tmpdir(), 'pdf-ocr-'));
  try {
    const info = await run(
      'pdfinfo',
      ['-f', '1', '-l', String(config.maxPages), filePath],
      workDir,
      deadline,
    );
    const totalPages = parsePageCount(info);
    if (totalPages === 0) {
      return '';
    }
    const sizes = parsePageSizes(info);
    const pagesToRead = Math.min(totalPages, config.maxPages);

    const pages: string[] = [];
    let stoppedByTime = false;
    let language = config.languages[0];
    for (let page = 1; page <= pagesToRead; page++) {
      const base = `page-${page}`;
      const image = `${base}.png`;
      try {
        await run(
          'pdftoppm',
          [
            '-r',
            String(pageResolution(sizes.get(page), config.dpi)),
            '-gray',
            '-png',
            '-f',
            String(page),
            '-l',
            String(page),
            '-singlefile',
            filePath,
            base,
          ],
          workDir,
          deadline,
        );
        if (page === 1) {
          const picked = await pickLanguage(image, config.languages, workDir, deadline);
          language = picked.language;
          if (picked.text != null) {
            pages.push(picked.text.trim());
            continue;
          }
        }
        const text = await run(
          'tesseract',
          [image, 'stdout', '-l', language, '--psm', '3'],
          workDir,
          deadline,
        );
        pages.push(text.trim());
      } catch (error) {
        if (error instanceof OcrTimeoutError) {
          stoppedByTime = true;
          break;
        }
        throw error;
      } finally {
        await rm(join(workDir, image), { force: true });
      }
    }

    const text = pages.filter(Boolean).join('\n\n');
    if (!text) {
      return '';
    }
    const notes: string[] = [];
    if (stoppedByTime) {
      notes.push(
        `[OCR stopped at the time limit after ${pages.length} of ${totalPages} pages; the rest of this file was not read.]`,
      );
    } else if (pagesToRead < totalPages) {
      notes.push(
        `[OCR read only the first ${pagesToRead} of ${totalPages} pages; the rest of this file was not read.]`,
      );
    }
    return [text, ...notes].join('\n\n');
  } catch (error) {
    logger.warn('[readScannedPdf] OCR of a PDF without text failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return '';
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
