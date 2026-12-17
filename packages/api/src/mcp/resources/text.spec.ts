import { FileContext, FileSources } from 'librechat-data-provider';
import type { StoredResourceFile } from '../types';
import { splitStoredFileText } from './text';

const stored = (overrides: Partial<StoredResourceFile> = {}): StoredResourceFile => ({
  file_id: 'file-1',
  filename: 'report.pdf',
  filepath: '/uploads/user/mcp-file-1__report.pdf',
  type: 'application/pdf',
  bytes: 10,
  embedded: false,
  object: 'file',
  user: 'user-1',
  source: FileSources.local,
  context: FileContext.message_attachment,
  ...overrides,
});

describe('splitStoredFileText', () => {
  it('moves the read text out of each stored file and joins it in order', () => {
    const { files, text } = splitStoredFileText([
      stored({ file_id: 'a', readText: 'first text' }),
      stored({ file_id: 'b', readText: 'second text' }),
    ]);
    expect(text).toBe('first text\n\nsecond text');
    expect(files.map((file) => file.file_id)).toEqual(['a', 'b']);
    expect(files.every((file) => !('readText' in file))).toBe(true);
  });

  it('leaves files without read text as they are', () => {
    const image = stored({ file_id: 'img', type: 'image/png', filename: 'chart.png' });
    const { files, text } = splitStoredFileText([image]);
    expect(text).toBe('');
    expect(files[0]).toBe(image);
  });

  it('drops an empty read text without adding a blank entry', () => {
    const { files, text } = splitStoredFileText([
      stored({ file_id: 'a', readText: '' }),
      stored({ file_id: 'b', readText: 'only text' }),
    ]);
    expect(text).toBe('only text');
    expect(files.every((file) => !('readText' in file))).toBe(true);
  });

  it('keeps the text of a file that was only read and leaves it out of the stored files', () => {
    const { files, text } = splitStoredFileText([
      { readText: 'read only text' } as StoredResourceFile,
      stored({ file_id: 'kept', type: 'image/png', filename: 'chart.png' }),
    ]);
    expect(text).toBe('read only text');
    expect(files.map((file) => file.file_id)).toEqual(['kept']);
  });
});
