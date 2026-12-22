import type { StoredResourceFile } from '../types';

/**
 * Takes the text read from a connector's files off the stored files: the text goes to the
 * model in the tool result, and the stored files go to the chat without it. A file that was
 * only read, not stored, has no `file_id` and gives only its text.
 */
export function splitStoredFileText(files: StoredResourceFile[]): {
  files: StoredResourceFile[];
  text: string;
} {
  const texts: string[] = [];
  const stored: StoredResourceFile[] = [];
  for (const file of files) {
    if (file.readText === undefined) {
      stored.push(file);
      continue;
    }
    const { readText, ...rest } = file;
    if (readText) {
      texts.push(readText);
    }
    if (rest.file_id) {
      stored.push(rest);
    }
  }
  return { files: stored, text: texts.join('\n\n') };
}
