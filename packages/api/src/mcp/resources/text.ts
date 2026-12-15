import type { StoredResourceFile } from '../types';

/**
 * Takes the text read from a connector's files off the stored files: the text goes to the
 * model in the tool result, and the stored files go to the chat without it.
 */
export function splitStoredFileText(files: StoredResourceFile[]): {
  files: StoredResourceFile[];
  text: string;
} {
  const texts: string[] = [];
  const stripped = files.map((file) => {
    if (file.readText === undefined) {
      return file;
    }
    const { readText, ...rest } = file;
    if (readText) {
      texts.push(readText);
    }
    return rest;
  });
  return { files: stripped, text: texts.join('\n\n') };
}
