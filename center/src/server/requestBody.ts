const DEFAULT_MAX_BODY_BYTES = 2 * 1024;
const MAX_ALLOWED_LIMIT_BYTES = 256 * 1024;
const DEFAULT_BODY_TIMEOUT_MS = 3_000;

export class RequestBodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RequestBodyError";
  }
}

export interface BoundedBodyOptions {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly tooLargeMessage?: string;
  readonly timeoutMessage?: string;
}

export async function readBoundedBytes(
  request: Request,
  options: BoundedBodyOptions = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  const tooLargeMessage = options.tooLargeMessage ?? "That request is too large.";
  const timeoutMessage = options.timeoutMessage ?? "The request took too long to send.";

  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ALLOWED_LIMIT_BYTES) {
    throw new RequestBodyError(500, "The request limit is invalid.");
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new RequestBodyError(413, tooLargeMessage);
  }
  if (!request.body) {
    throw new RequestBodyError(400, "Expected a request body.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  let requestAborted = request.signal.aborted;
  const cancelForAbort = () => {
    requestAborted = true;
    void reader.cancel().catch(() => undefined);
  };
  request.signal.addEventListener("abort", cancelForAbort, { once: true });
  if (requestAborted) void reader.cancel().catch(() => undefined);
  const deadline = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyError(413, tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", cancelForAbort);
    reader.releaseLock();
  }

  if (timedOut || requestAborted) {
    throw new RequestBodyError(408, timeoutMessage);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function readBoundedText(
  request: Request,
  options: BoundedBodyOptions = {},
): Promise<string> {
  const bytes = await readBoundedBytes(request, options);
  return new TextDecoder().decode(bytes);
}

export async function readBoundedJson(
  request: Request,
  options: BoundedBodyOptions = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ALLOWED_LIMIT_BYTES) {
    throw new RequestBodyError(500, "The request limit is invalid.");
  }
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!/^application\/json(?:\s*;|$)/u.test(contentType)) {
    throw new RequestBodyError(415, "Expected a JSON body.");
  }
  let text: string;
  try {
    text = await readBoundedText(request, options);
  } catch (error) {
    if (error instanceof RequestBodyError && error.status === 400) {
      throw new RequestBodyError(400, "Expected a JSON body.");
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestBodyError(400, "Expected a JSON body.");
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
