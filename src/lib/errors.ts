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
