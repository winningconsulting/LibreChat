const { STORED_FILES_ARTIFACT_KEY } = require('@librechat/api');
const { joinKeptCall, keptCallKey, REPEATED_CALL_NOTE } = require('./joinKeptCalls');

describe('keptCallKey', () => {
  const call = { runId: 'run-1', serverName: 'files', toolName: 'download', args: { id: 'a' } };

  it('names a call that keeps a file by its response, server, tool and arguments', () => {
    expect(keptCallKey({ ...call, keep: true })).toBe(keptCallKey({ ...call, keep: true }));
    expect(keptCallKey({ ...call, keep: true })).not.toBe(
      keptCallKey({ ...call, keep: true, args: { id: 'b' } }),
    );
    expect(keptCallKey({ ...call, keep: true })).not.toBe(
      keptCallKey({ ...call, keep: true, runId: 'run-2' }),
    );
  });

  it('gives no name to a call that keeps no file or has no response', () => {
    expect(keptCallKey({ ...call, keep: false })).toBeUndefined();
    expect(keptCallKey({ ...call, keep: true, runId: undefined })).toBeUndefined();
  });
});

describe('joinKeptCall', () => {
  const stored = (text) => [text, { [STORED_FILES_ARTIFACT_KEY]: [{ file_id: 'f1' }], ui: 1 }];

  it('runs identical calls once and gives the others a note without the files', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const call = jest.fn(async () => {
      await gate;
      return stored('file text');
    });

    const first = joinKeptCall('k1', call);
    const second = joinKeptCall('k1', call);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(call).toHaveBeenCalledTimes(1);
    expect(a).toEqual(stored('file text'));
    expect(b).toEqual([REPEATED_CALL_NOTE, { ui: 1 }]);
  });

  it('runs the call again once the first one is over', async () => {
    const call = jest.fn(async () => stored('file text'));

    await joinKeptCall('k2', call);
    await joinKeptCall('k2', call);

    expect(call).toHaveBeenCalledTimes(2);
  });

  it('runs a call without a name every time', async () => {
    const call = jest.fn(async () => stored('file text'));

    await Promise.all([joinKeptCall(undefined, call), joinKeptCall(undefined, call)]);

    expect(call).toHaveBeenCalledTimes(2);
  });

  it('gives the joined calls the same failure', async () => {
    const call = jest.fn(async () => {
      throw new Error('download failed');
    });

    const results = await Promise.allSettled([joinKeptCall('k3', call), joinKeptCall('k3', call)]);

    expect(call).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.reason?.message)).toEqual([
      'download failed',
      'download failed',
    ]);
  });
});
