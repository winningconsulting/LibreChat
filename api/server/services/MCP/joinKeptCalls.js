const { STORED_FILES_ARTIFACT_KEY } = require('@librechat/api');

/** What a repeated call returns, so the model knows where its result is. */
const REPEATED_CALL_NOTE =
  'Same call as another one in this response: its result and its file are in that call.';

/** Calls that keep a file and are still running, by name. */
const running = new Map();

/**
 * Names a call that keeps a file in the conversation, by its response, server, tool and
 * arguments, so a model that sends the same download twice at once gets the file once.
 * A call that keeps no file, or has no response id, gets no name and always runs.
 */
function keptCallKey({ keep, runId, serverName, toolName, args }) {
  if (!keep || !runId) {
    return undefined;
  }
  return JSON.stringify([runId, serverName, toolName, args]);
}

/**
 * Runs a named call once while it is running: an identical call made meanwhile waits for it and
 * gets a note instead of the text, without the stored files, so the file shows once. A result
 * that stored no file is given to both as it is.
 */
async function joinKeptCall(key, call) {
  if (!key) {
    return call();
  }
  const first = running.get(key);
  if (first) {
    const result = await first;
    const artifacts = Array.isArray(result) ? result[1] : undefined;
    if (!artifacts?.[STORED_FILES_ARTIFACT_KEY]) {
      return result;
    }
    const { [STORED_FILES_ARTIFACT_KEY]: _stored, ...rest } = artifacts;
    return [REPEATED_CALL_NOTE, rest];
  }
  const promise = call();
  running.set(key, promise);
  try {
    return await promise;
  } finally {
    running.delete(key);
  }
}

module.exports = { joinKeptCall, keptCallKey, REPEATED_CALL_NOTE };
