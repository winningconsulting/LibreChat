import type { JsonSchema } from '../files';
import {
  KEEP_FILE_ARGUMENT,
  addKeepFileArgument,
  addKeepFileArgumentToTools,
  keepsFilesOnRequest,
  takeKeepFileArgument,
} from './keep';

describe('keepsFilesOnRequest', () => {
  it('is on only for servers set to onRequest', () => {
    expect(keepsFilesOnRequest({ persistResourceBlobs: 'onRequest' })).toBe(true);
    expect(keepsFilesOnRequest({ persistResourceBlobs: true })).toBe(false);
    expect(keepsFilesOnRequest({})).toBe(false);
    expect(keepsFilesOnRequest(undefined)).toBe(false);
  });
});

describe('addKeepFileArgument', () => {
  it('adds an optional boolean the model sets to keep the file', () => {
    const schema = addKeepFileArgument({
      type: 'object',
      properties: { tool_name: { type: 'string' } },
      required: ['tool_name'],
    } as JsonSchema);
    expect(schema.properties?.[KEEP_FILE_ARGUMENT]).toEqual(
      expect.objectContaining({ type: 'boolean', description: expect.any(String) }),
    );
    expect(schema.properties?.tool_name).toEqual({ type: 'string' });
    expect(schema.required).toEqual(['tool_name']);
  });

  it('adds properties to an object schema that has none', () => {
    const schema = addKeepFileArgument({ type: 'object' } as JsonSchema);
    expect(Object.keys(schema.properties ?? {})).toEqual([KEEP_FILE_ARGUMENT]);
  });

  it('leaves a schema that is not an object as it is', () => {
    const schema = { type: 'string' as const };
    expect(addKeepFileArgument(schema)).toBe(schema);
  });

  it('leaves a tool that already has an argument with that name as it is', () => {
    const schema = {
      type: 'object' as const,
      properties: { [KEEP_FILE_ARGUMENT]: { type: 'string' as const } },
    };
    expect(addKeepFileArgument(schema)).toBe(schema);
  });
});

describe('addKeepFileArgumentToTools', () => {
  it('adds the argument to every tool of a catalog', () => {
    const tools = addKeepFileArgumentToTools({
      a: { type: 'function', function: { name: 'a', parameters: { type: 'object' } } },
      b: { type: 'function', function: { name: 'b', parameters: { type: 'object' } } },
    } as never);
    for (const tool of Object.values(tools)) {
      const parameters = tool.function.parameters as JsonSchema;
      expect(parameters.properties).toHaveProperty(KEEP_FILE_ARGUMENT);
    }
  });
});

describe('takeKeepFileArgument', () => {
  it('takes the argument off and reports whether the model asked to keep the file', () => {
    expect(takeKeepFileArgument({ tool_name: 'x', [KEEP_FILE_ARGUMENT]: true })).toEqual({
      keep: true,
      args: { tool_name: 'x' },
    });
    expect(takeKeepFileArgument({ tool_name: 'x', [KEEP_FILE_ARGUMENT]: false })).toEqual({
      keep: false,
      args: { tool_name: 'x' },
    });
  });

  it('does not keep the file when the argument is missing', () => {
    const args = { tool_name: 'x' };
    expect(takeKeepFileArgument(args)).toEqual({ keep: false, args });
  });

  it('accepts the text true, which some models send', () => {
    expect(takeKeepFileArgument({ [KEEP_FILE_ARGUMENT]: 'true' }).keep).toBe(true);
    expect(takeKeepFileArgument({ [KEEP_FILE_ARGUMENT]: 'yes' }).keep).toBe(false);
  });

  it('handles arguments sent as JSON text', () => {
    const { keep, args } = takeKeepFileArgument(
      JSON.stringify({ tool_name: 'x', [KEEP_FILE_ARGUMENT]: true }),
    );
    expect(keep).toBe(true);
    expect(JSON.parse(args as string)).toEqual({ tool_name: 'x' });
  });

  it('leaves arguments it cannot read as they are', () => {
    expect(takeKeepFileArgument('not json')).toEqual({ keep: false, args: 'not json' });
    expect(takeKeepFileArgument(undefined)).toEqual({ keep: false, args: undefined });
    expect(takeKeepFileArgument(['a'])).toEqual({ keep: false, args: ['a'] });
  });
});
