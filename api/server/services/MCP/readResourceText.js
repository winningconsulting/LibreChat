const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs/promises');
const { logger } = require('@librechat/data-schemas');
const { calculateMaxToolResultChars } = require('@librechat/agents');
const {
  FileSources,
  EModelEndpoint,
  EToolResources,
  AgentCapabilities,
  mergeFileConfig,
  normalizeEndpointName,
  isNativelyReadableText,
} = require('librechat-data-provider');
const {
  parseText,
  countTokens,
  READ_ONLY_NOTE,
  getTruncationNote,
  processTextWithTokenLimit,
  extractInspectableFileText,
  getUploadExtractedTextPlan,
  UPLOAD_EXTRACTED_TEXT_PLANS,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { loadAuthValues } = require('~/server/services/Tools/credentials');
const { checkCapability } = require('~/server/services/Config');
const { readEmailText } = require('./readEmailText');

/**
 * Pulls the text out of a file with the readers a person's upload goes through: the configured
 * OCR, the document reader service (RAG `/text`) or the built-in document parser, chosen by the
 * same rule as an upload.
 *
 * @param {object} params
 * @param {ServerRequest} params.req
 * @param {Express.Multer.File} params.file
 * @param {string} [params.file_id]
 * @returns {Promise<string | undefined>}
 */
async function extractText({ req, file, file_id }) {
  const appConfig = req.config;
  const fileConfig = mergeFileConfig(appConfig?.fileConfig);
  const plan = getUploadExtractedTextPlan({
    endpoint: EModelEndpoint.agents,
    toolResource: EToolResources.context,
    mimeType: file.mimetype,
    fileConfig,
    ocrConfigured: appConfig?.ocr != null,
    ragConfigured: !!process.env.RAG_API_URL,
  });

  const documentParser = async () => {
    const { handleFileUpload } = getStrategyFunctions(FileSources.document_parser);
    return handleFileUpload({ req, file, loadAuthValues });
  };

  const extract = async () => {
    if (plan === UPLOAD_EXTRACTED_TEXT_PLANS.configuredOCR) {
      if (!(await checkCapability(req, AgentCapabilities.ocr))) {
        throw new Error('OCR capability is not enabled for Agents');
      }
      try {
        const { handleFileUpload } = getStrategyFunctions(
          appConfig?.ocr?.strategy ?? FileSources.document_parser,
        );
        return await handleFileUpload({ req, file, loadAuthValues });
      } catch (error) {
        logger.warn('[readResourceText] Configured OCR failed, using the document parser', {
          error: error?.message,
        });
        return documentParser();
      }
    }
    if (plan === UPLOAD_EXTRACTED_TEXT_PLANS.documentParser) {
      return documentParser();
    }
    if (plan === UPLOAD_EXTRACTED_TEXT_PLANS.configuredRAG) {
      try {
        return await parseText({ req, file, file_id, allowNativeFallback: false });
      } catch (error) {
        logger.warn('[readResourceText] Document reader service unavailable, using the parser', {
          error: error?.message,
        });
        return documentParser();
      }
    }
    if (!fileConfig.checkType(file.mimetype, fileConfig.text?.supportedMimeTypes || [])) {
      throw new Error(`file type ${file.mimetype} is not supported for text parsing`);
    }
    return parseText({
      req,
      file,
      file_id,
      allowNativeFallback: isNativelyReadableText(file.mimetype),
    });
  };

  const result = await extractInspectableFileText({ filters: appConfig?.filters, extract });
  return result?.text;
}

/** Room left in a tool result for the connector's own text and the stored file's name. */
const TOOL_RESULT_HEADROOM_CHARS = 2000;

/**
 * The most characters one tool result can carry to the model for this request: the endpoint's
 * `maxToolResultChars` when set, otherwise the share of the context window the agent run gives
 * a tool result. Past it the run cuts the middle out of the result, so the text is cut here
 * first, from the end, with a note that says how much of the file the model has.
 */
function getToolResultBudget(req) {
  const appConfig = req.config;
  const endpoint = req.body?.endpoint;
  const custom =
    endpoint != null
      ? (appConfig?.endpoints?.custom ?? []).find(
          (config) => normalizeEndpointName(config.name) === normalizeEndpointName(endpoint),
        )
      : undefined;
  const configured = custom?.maxToolResultChars ?? appConfig?.endpoints?.all?.maxToolResultChars;
  if (configured > 0) {
    return configured;
  }
  const contextTokens = Number(req.body?.maxContextTokens);
  return calculateMaxToolResultChars(contextTokens > 0 ? contextTokens : undefined);
}

/** The same frame an upload's text gets in the prompt, so the model reads both alike. */
async function frameForModel({ req, filename, text }) {
  const { fileTokenLimit } = mergeFileConfig(req.config?.fileConfig);
  let shown = text;
  if (fileTokenLimit) {
    const limited = await processTextWithTokenLimit({
      text,
      tokenLimit: fileTokenLimit,
      tokenCountFn: (value) => countTokens(value),
    });
    shown = limited.text;
  }
  const charBudget = Math.max(getToolResultBudget(req) - TOOL_RESULT_HEADROOM_CHARS, 1000);
  if (shown.length > charBudget) {
    shown = shown.slice(0, charBudget);
  }
  const note =
    shown.length < text.length ? `\n${getTruncationNote(shown.length, text.length)}\n` : '';
  return `Attached document(s):\n\`\`\`md\n# "${filename}"\n${shown}\n${note}\`\`\``;
}

function cleanName(filename) {
  return String(filename || 'file')
    .replace(/["\n\r]/g, ' ')
    .slice(0, 200);
}

/** Writes one file into the work folder and reads its text with the upload's readers. */
async function readFileText({ req, workDir, name, filename, mimeType, buffer, file_id }) {
  const extension = path
    .extname(filename)
    .toLowerCase()
    .replace(/[^.a-z0-9]/g, '');
  const filePath = path.join(workDir, `${name}${extension}`);
  await fs.writeFile(filePath, buffer);
  const file = {
    path: filePath,
    originalname: filename,
    mimetype: mimeType,
    size: buffer.length,
  };
  return extractText({ req, file, file_id });
}

/**
 * The text of an e-mail message: its headers and body, and each attachment read like a
 * connector file, each in a file of its own in the work folder.
 */
function readEmailFile({ req, workDir, buffer }) {
  let count = 0;
  return readEmailText(buffer, {
    readAttachment: ({ filename, mimeType, content }) => {
      count += 1;
      return readFileText({
        req,
        workDir,
        name: `attachment-${count}`,
        filename,
        mimeType,
        buffer: content,
      });
    },
  });
}

/**
 * Reads the text of a file a connector returned, the way an upload is read, and frames it for
 * the model. An e-mail message is read with its attachments (see `readEmailText`). Images are
 * shown in the chat and get no text. Never throws: a file that cannot be
 * read gets a line that says so, which the model can pass on to the person.
 *
 * @param {object} params
 * @param {ServerRequest} params.req
 * @param {import('@librechat/api').ValidatedResourceBlob} params.resource
 * @param {import('@librechat/api').StoredResourceFile} [params.storedFile]
 * @returns {Promise<string>}
 */
async function readResourceText({ req, resource, storedFile }) {
  if (resource.mimeType.startsWith('image/')) {
    return '';
  }
  const filename = cleanName(storedFile?.filename ?? resource.filename);
  let workDir;
  try {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-file-'));
    const text =
      resource.mimeType === 'message/rfc822'
        ? await readEmailFile({ req, workDir, buffer: resource.buffer })
        : await readFileText({
            req,
            workDir,
            name: 'file',
            filename,
            mimeType: resource.mimeType,
            buffer: resource.buffer,
            file_id: storedFile?.file_id ?? crypto.randomUUID(),
          });
    if (!text?.trim()) {
      return `Attached document "${filename}": no text was found in it.`;
    }
    return await frameForModel({ req, filename, text });
  } catch (error) {
    const reason = String(error?.message || 'it could not be read').slice(0, 300);
    logger.warn('[readResourceText] Could not read the text of a connector file', {
      filename,
      reason,
    });
    return `Attached document "${filename}": its text could not be read (${reason}).`;
  } finally {
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Wraps the function that saves a connector's files so it also reads their text for the model.
 * The text rides on each stored file as `readText`, which the MCP manager moves into the tool
 * result and strips before the files reach the chat.
 *
 * @param {import('@librechat/api').PersistResourceBlobs} persist
 * @returns {import('@librechat/api').PersistResourceBlobs}
 */
function withResourceText(persist) {
  return async (resources, context) => {
    const stored = await persist(resources, context);
    return Promise.all(
      stored.map(async (storedFile, index) => {
        const resource = resources[index];
        if (!resource) {
          return storedFile;
        }
        const readText = await readResourceText({ req: context.req, resource, storedFile });
        return readText ? { ...storedFile, readText } : storedFile;
      }),
    );
  };
}

/**
 * For a server that keeps files only on request (`persistResourceBlobs: 'onRequest'`), on a
 * call where the model did not ask to keep them: documents are read for the model and not
 * stored. Images are stored, since they have no text and the chat is the only way to use them.
 *
 * @param {import('@librechat/api').PersistResourceBlobs} persist
 * @returns {import('@librechat/api').PersistResourceBlobs}
 */
function readWithoutKeeping(persist) {
  return async (resources, context) => {
    const isImage = (resource) => resource.mimeType.startsWith('image/');
    const images = resources.filter(isImage);
    const storedImages = images.length ? await persist(images, context) : [];
    let nextImage = 0;
    const files = await Promise.all(
      resources.map(async (resource) => {
        if (isImage(resource)) {
          return storedImages[nextImage++];
        }
        return { readText: await readResourceText({ req: context.req, resource }) };
      }),
    );
    const lastRead = files.findLastIndex((file) => file?.readText != null);
    if (lastRead >= 0) {
      files[lastRead] = { readText: `${files[lastRead].readText}\n${READ_ONLY_NOTE}` };
    }
    return files.filter(Boolean);
  };
}

module.exports = { readResourceText, withResourceText, readWithoutKeeping };
