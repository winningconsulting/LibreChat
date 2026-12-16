import type { LCAvailableTools } from '../types';
import type { JsonSchema } from '../files';

/**
 * The argument added to the tools of a server set to `persistResourceBlobs: 'onRequest'`.
 * The model sets it when the person wants the file itself in the conversation; it is taken
 * off the call before the server sees it.
 */
export const KEEP_FILE_ARGUMENT = 'keep_file_in_conversation';

export const KEEP_FILE_DESCRIPTION: string =
  'Set to true only when the person asks for the file itself in the conversation, for example ' +
  'to receive, attach or download it. Leave it out to read, summarize or analyze a file: its ' +
  'text comes back either way.';

/** Ends the text of files that were only read, so the model offers, once, to bring them in. */
export const READ_ONLY_NOTE: string =
  'Only read: this file is not in the conversation. If none of your earlier answers in this ' +
  'conversation offered to bring a file into it, end your answer with one short line offering to; ' +
  'otherwise do not mention it.';

/** Whether a server keeps its files only when the model asks for them. */
export function keepsFilesOnRequest(config?: { persistResourceBlobs?: unknown }): boolean {
  return config?.persistResourceBlobs === 'onRequest';
}

/** Adds the keep-file argument to a tool's input schema. */
export function addKeepFileArgument<T extends JsonSchema>(schema: T): T {
  if (schema.type !== 'object' || schema.properties?.[KEEP_FILE_ARGUMENT]) {
    return schema;
  }
  return {
    ...schema,
    properties: {
      ...(schema.properties ?? {}),
      [KEEP_FILE_ARGUMENT]: { type: 'boolean', description: KEEP_FILE_DESCRIPTION },
    },
  };
}

/** Adds the keep-file argument to every tool of a catalog. */
export function addKeepFileArgumentToTools(tools: LCAvailableTools): LCAvailableTools {
  const result: LCAvailableTools = {};
  for (const [name, tool] of Object.entries(tools)) {
    const parameters = tool.function?.parameters as JsonSchema | undefined;
    result[name] = parameters
      ? {
          ...tool,
          function: {
            ...tool.function,
            parameters: addKeepFileArgument(parameters) as typeof tool.function.parameters,
          },
        }
      : tool;
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function takeFrom(args: Record<string, unknown>): { keep: boolean; args: Record<string, unknown> } {
  if (!(KEEP_FILE_ARGUMENT in args)) {
    return { keep: false, args };
  }
  const { [KEEP_FILE_ARGUMENT]: value, ...rest } = args;
  return { keep: value === true || value === 'true', args: rest };
}

/** Takes the keep-file argument off a tool call and says whether the model asked to keep the file. */
export function takeKeepFileArgument(args: unknown): { keep: boolean; args: unknown } {
  if (isPlainObject(args)) {
    return takeFrom(args);
  }
  if (typeof args === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return { keep: false, args };
    }
    if (isPlainObject(parsed) && KEEP_FILE_ARGUMENT in parsed) {
      const taken = takeFrom(parsed);
      return { keep: taken.keep, args: JSON.stringify(taken.args) };
    }
  }
  return { keep: false, args };
}
