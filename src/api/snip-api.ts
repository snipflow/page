import type { z } from 'zod'
import type {
  AuthResponse,
  CreateSnipResponse,
  DraftContent,
  HealthResponse,
  ListSnipsResponse,
  ObjectResponseMetadata,
  ReadSnipResponse,
  SendOptions,
  StatsResponse,
} from '../domain/models.ts'
import { prepareDraftUpload } from '../domain/models.ts'
import { requireSnipKey } from '../domain/validation.ts'
import { SnipApiError, type ApiOperation } from './errors.ts'
import {
  buildAuthorizationHeaders,
  buildCreateHeaders,
  parseObjectResponseMetadata,
} from './headers.ts'
import {
  authResponseSchema,
  createSnipResponseSchema,
  errorResponseSchema,
  healthResponseSchema,
  listSnipsResponseSchema,
  statsResponseSchema,
} from './schemas.ts'

const PART_BYTES = 99_999

type FetchImplementation = typeof fetch

export interface SnipApiOptions {
  getToken: () => string | null
  getSessionId?: () => string | null
  baseUrl?: string
  fetch?: FetchImplementation
  onUnauthorized?: (sessionId: string | null) => void
}

export interface CreateSnipInput {
  content: DraftContent
  options: SendOptions
  source?: string
}

export interface SnipReadProgress {
  loaded: number
  total: number | null
}

export interface SnipReadCallbacks {
  onMetadata?: (metadata: ObjectResponseMetadata) => void
  onProgress?: (progress: SnipReadProgress) => void
}

export interface SnipApi {
  health(signal?: AbortSignal): Promise<HealthResponse>
  authenticate(signal?: AbortSignal): Promise<AuthResponse>
  create(
    input: CreateSnipInput,
    signal?: AbortSignal,
  ): Promise<CreateSnipResponse>
  list(cursor?: string, signal?: AbortSignal): Promise<ListSnipsResponse>
  read(
    key: string,
    signal?: AbortSignal,
    callbacks?: SnipReadCallbacks,
  ): Promise<ReadSnipResponse>
  delete(key: string, signal?: AbortSignal): Promise<void>
  stats(signal?: AbortSignal): Promise<StatsResponse>
}

interface RequestOptions {
  method: 'DELETE' | 'GET' | 'POST'
  operation: ApiOperation
  expectedStatus: number
  headers?: Headers
  body?: Blob
  authSessionId?: string | null
  signal?: AbortSignal
}

function isWriteOperation(operation: ApiOperation) {
  return operation === 'create' || operation === 'delete'
}

function isAbortError(cause: unknown) {
  return cause instanceof Error && cause.name === 'AbortError'
}

function throwIfRequestAborted(
  signal: AbortSignal | undefined,
  operation: ApiOperation,
) {
  if (!signal?.aborted) return
  throw new SnipApiError('Request was aborted', {
    kind: 'aborted',
    operation,
    outcome: 'rejected',
  })
}

function buildRequestUrl(baseUrl: string, path: string) {
  if (!baseUrl) {
    return path
  }
  return new URL(
    path.replace(/^\//, ''),
    baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`,
  ).toString()
}

async function parseControlResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
  operation: ApiOperation,
): Promise<T> {
  let responseText: string
  try {
    responseText = await response.text()
  } catch (cause) {
    const aborted = isAbortError(cause)
    throw new SnipApiError(
      aborted
        ? 'Control response body reading was aborted'
        : 'Control response body could not be read',
      {
        kind: aborted ? 'aborted' : 'network',
        operation,
        outcome: isWriteOperation(operation) ? 'unknown' : 'rejected',
        status: response.status,
        requestId: response.headers.get('x-request-id'),
        cause,
      },
    )
  }

  let value: unknown
  try {
    value = JSON.parse(responseText)
  } catch (cause) {
    throw new SnipApiError('Control endpoint returned invalid JSON', {
      kind: 'protocol',
      operation,
      outcome: isWriteOperation(operation) ? 'unknown' : 'rejected',
      status: response.status,
      requestId: response.headers.get('x-request-id'),
      cause,
    })
  }

  const result = schema.safeParse(value)
  if (!result.success) {
    throw new SnipApiError('Control endpoint returned an invalid response', {
      kind: 'protocol',
      operation,
      outcome: isWriteOperation(operation) ? 'unknown' : 'rejected',
      status: response.status,
      requestId: response.headers.get('x-request-id'),
      cause: result.error,
    })
  }
  return result.data
}

async function parseErrorResponse(response: Response, captureExcerpt: boolean) {
  let responseText: string
  try {
    responseText = await response.text()
  } catch (cause) {
    return { cause }
  }

  try {
    const value: unknown = JSON.parse(responseText)
    const result = errorResponseSchema.safeParse(value)
    if (result.success) {
      return {
        payload: {
          code: result.data.error.code,
          message: result.data.error.message,
          requestId:
            result.data.error.requestId ?? response.headers.get('x-request-id'),
          issues: result.data.error.issues ?? [],
        },
      }
    }
  } catch {
    // A proxy can return an error in plain text or HTML.
  }

  if (!captureExcerpt || !responseText.trim()) return {}
  const maxLength = 16_384
  return {
    responseExcerpt:
      responseText.length > maxLength
        ? `${responseText.slice(0, maxLength)}\n[Response truncated]`
        : responseText,
  }
}

function requireRuntimeToken(
  getToken: SnipApiOptions['getToken'],
  operation: ApiOperation,
) {
  const token = getToken()
  if (!token) {
    throw new SnipApiError('A runtime token is required', {
      kind: 'configuration',
      operation,
      outcome: 'rejected',
    })
  }
  return token
}

export function createSnipApi({
  getToken,
  getSessionId,
  baseUrl = '',
  fetch: fetchImplementation = globalThis.fetch,
  onUnauthorized,
}: SnipApiOptions): SnipApi {
  async function request(path: string, options: RequestOptions) {
    throwIfRequestAborted(options.signal, options.operation)

    const init: RequestInit = {
      method: options.method,
      cache: 'no-store',
    }
    if (options.headers) {
      init.headers = options.headers
    }
    if (options.body) {
      init.body = await options.body.arrayBuffer()
      throwIfRequestAborted(options.signal, options.operation)
    }
    if (options.signal) {
      init.signal = options.signal
    }

    let response: Response
    try {
      response = await fetchImplementation(buildRequestUrl(baseUrl, path), init)
    } catch (cause) {
      const aborted = isAbortError(cause)
      throw new SnipApiError(
        aborted ? 'Request was aborted' : 'Network request failed',
        {
          kind: aborted ? 'aborted' : 'network',
          operation: options.operation,
          outcome: isWriteOperation(options.operation) ? 'unknown' : 'rejected',
          cause,
        },
      )
    }

    if (response.status === options.expectedStatus) {
      return response
    }

    if (!response.ok || response.status !== options.expectedStatus) {
      const errorResponse = await parseErrorResponse(
        response,
        options.operation === 'create',
      )
      if (response.status === 401) {
        onUnauthorized?.(options.authSessionId ?? null)
      }
      throw new SnipApiError(
        errorResponse.payload?.message ??
          `Unexpected HTTP status ${response.status}`,
        {
          kind: response.ok ? 'protocol' : 'http',
          operation: options.operation,
          outcome:
            isWriteOperation(options.operation) &&
            (response.ok || response.status >= 500)
              ? 'unknown'
              : 'rejected',
          status: response.status,
          ...errorResponse,
          requestId: response.headers.get('x-request-id'),
        },
      )
    }

    return response
  }

  function authorization(operation: ApiOperation) {
    const token = requireRuntimeToken(getToken, operation)
    return {
      headers: buildAuthorizationHeaders(token),
      sessionId: getSessionId?.() ?? null,
      token,
    }
  }

  return {
    async health(signal) {
      const response = await request('/health', {
        method: 'GET',
        operation: 'health',
        expectedStatus: 200,
        ...(signal ? { signal } : {}),
      })
      return parseControlResponse(response, healthResponseSchema, 'health')
    },

    async authenticate(signal) {
      const currentAuthorization = authorization('auth')
      const response = await request('/health/auth', {
        method: 'GET',
        operation: 'auth',
        expectedStatus: 200,
        headers: currentAuthorization.headers,
        authSessionId: currentAuthorization.sessionId,
        ...(signal ? { signal } : {}),
      })
      return parseControlResponse(response, authResponseSchema, 'auth')
    },

    async create(input, signal) {
      const currentAuthorization = authorization('create')
      const upload = prepareDraftUpload(input.content)
      const headers = buildCreateHeaders({
        token: currentAuthorization.token,
        upload,
        options: input.options,
        ...(input.source ? { source: input.source } : {}),
      })
      throwIfRequestAborted(signal, 'create')
      const source = new Response(await upload.body.arrayBuffer())
      const compressed = await new Response(
        source.body!.pipeThrough(new CompressionStream('gzip')),
      ).blob()
      const id = crypto.randomUUID()
      for (let offset = 0; ; offset += PART_BYTES) {
        const end = Math.min(offset + PART_BYTES, compressed.size)
        const last = end === compressed.size
        const partHeaders = new Headers(headers)
        partHeaders.set(
          'X-Snip-Upload',
          `gzip ${id} ${offset}/${compressed.size} ${upload.body.size}`,
        )
        const response = await request('/snip', {
          method: 'POST',
          operation: 'create',
          expectedStatus: last ? 201 : 204,
          headers: partHeaders,
          body: compressed.slice(offset, end),
          authSessionId: currentAuthorization.sessionId,
          ...(signal ? { signal } : {}),
        })
        if (last) {
          return parseControlResponse(
            response,
            createSnipResponseSchema,
            'create',
          )
        }
      }
    },

    async list(cursor, signal) {
      const search = new URLSearchParams()
      if (cursor !== undefined) {
        if (!cursor) {
          throw new SnipApiError('Cursor cannot be empty', {
            kind: 'configuration',
            operation: 'list',
            outcome: 'rejected',
          })
        }
        search.set('cursor', cursor)
      }
      const query = search.size ? `?${search.toString()}` : ''
      const currentAuthorization = authorization('list')
      const response = await request(`/snip${query}`, {
        method: 'GET',
        operation: 'list',
        expectedStatus: 200,
        headers: currentAuthorization.headers,
        authSessionId: currentAuthorization.sessionId,
        ...(signal ? { signal } : {}),
      })
      return parseControlResponse(response, listSnipsResponseSchema, 'list')
    },

    async read(key, signal, callbacks) {
      const validKey = requireSnipKey(key)
      const currentAuthorization = authorization('read')
      const response = await request(`/snip/${encodeURIComponent(validKey)}`, {
        method: 'GET',
        operation: 'read',
        expectedStatus: 200,
        headers: currentAuthorization.headers,
        authSessionId: currentAuthorization.sessionId,
        ...(signal ? { signal } : {}),
      })
      const metadata = parseObjectResponseMetadata(validKey, response.headers)
      callbacks?.onMetadata?.(metadata)
      const total = metadata.contentLength
      callbacks?.onProgress?.({ loaded: 0, total })

      let body: Blob
      try {
        if (!response.body) {
          body = await response.blob()
          callbacks?.onProgress?.({ loaded: body.size, total })
        } else {
          const reader = response.body.getReader()
          const chunks: ArrayBuffer[] = []
          let loaded = 0
          try {
            while (true) {
              throwIfRequestAborted(signal, 'read')
              const result = await reader.read()
              if (result.done) break
              if (!result.value) continue
              chunks.push(new Uint8Array(result.value).slice().buffer)
              loaded += result.value.byteLength
              callbacks?.onProgress?.({ loaded, total })
            }
          } finally {
            reader.releaseLock()
          }
          body = new Blob(chunks, { type: metadata.contentType })
          callbacks?.onProgress?.({ loaded, total })
        }
      } catch (cause) {
        if (cause instanceof SnipApiError) throw cause
        const aborted = isAbortError(cause)
        throw new SnipApiError(
          aborted
            ? 'Object response body reading was aborted'
            : 'Object response body could not be read',
          {
            kind: aborted ? 'aborted' : 'network',
            operation: 'read',
            outcome: 'rejected',
            requestId: response.headers.get('x-request-id'),
            cause,
          },
        )
      }
      return {
        key: validKey,
        body,
        metadata,
      }
    },

    async delete(key, signal) {
      const validKey = requireSnipKey(key)
      const currentAuthorization = authorization('delete')
      await request(`/snip/${encodeURIComponent(validKey)}`, {
        method: 'DELETE',
        operation: 'delete',
        expectedStatus: 204,
        headers: currentAuthorization.headers,
        authSessionId: currentAuthorization.sessionId,
        ...(signal ? { signal } : {}),
      })
    },

    async stats(signal) {
      const currentAuthorization = authorization('stats')
      const response = await request('/stats', {
        method: 'GET',
        operation: 'stats',
        expectedStatus: 200,
        headers: currentAuthorization.headers,
        authSessionId: currentAuthorization.sessionId,
        ...(signal ? { signal } : {}),
      })
      return parseControlResponse(response, statsResponseSchema, 'stats')
    },
  }
}
