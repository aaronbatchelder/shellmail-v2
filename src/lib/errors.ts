// src/lib/errors.ts
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public nextStep: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function errorBody(e: ApiError): Record<string, unknown> {
  return { ...e.extra, error: e.code, message: e.message, next_step: e.nextStep };
}

// v1's error body (its paths under /api/): `error` is the human message, as v1 clients print it. v2's code
// and next step ride along, so nothing is lost for a client that knows them.
export function v1ErrorBody(e: ApiError): Record<string, unknown> {
  return { ...e.extra, error: e.message, code: e.code, next_step: e.nextStep };
}

export const isV1Path = (path: string) => path === "/api" || path.startsWith("/api/");
