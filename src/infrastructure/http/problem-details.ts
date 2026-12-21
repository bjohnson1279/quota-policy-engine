import { ZodError } from 'zod';
import { QuotaStateConflictError } from '../../application/index.js';
import { DomainValidationError } from '../../domain/index.js';

export interface ProblemDetailError {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly instance: string;
  readonly errors?: readonly ProblemDetailError[];
}

export function buildProblemDetails(
  status: number,
  title: string,
  detail: string,
  instance: string,
  typeSlug: string,
  errors?: readonly ProblemDetailError[],
): ProblemDetails {
  return {
    type: `https://quota-policy-engine.dev/problems/${typeSlug}`,
    title,
    status,
    detail,
    instance,
    ...(errors && errors.length > 0 ? { errors } : {}),
  };
}

export function mapErrorToProblemDetails(
  err: unknown,
  instance: string,
): ProblemDetails {
  if (err instanceof ZodError) {
    return buildProblemDetails(
      400,
      'Validation Failed',
      'One or more request fields failed schema validation.',
      instance,
      'validation-error',
      err.issues.map((issue) => ({
        path: issue.path.join('.') || '$',
        code: issue.code,
        message: issue.message,
      })),
    );
  }

  if (err instanceof DomainValidationError) {
    return buildProblemDetails(
      400,
      'Domain Validation Error',
      err.message,
      instance,
      'domain-validation-error',
      [
        {
          path: err.field ?? '$',
          code: err.code,
          message: err.message,
        },
      ],
    );
  }

  if (err instanceof QuotaStateConflictError) {
    return buildProblemDetails(
      503,
      'State Contention',
      'The quota state for this partition is under heavy concurrent update; retry shortly.',
      instance,
      'state-contention',
    );
  }

  if (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    typeof (err as { statusCode: unknown }).statusCode === 'number'
  ) {
    const status = (err as { statusCode: number }).statusCode;
    const message =
      'message' in err && typeof (err as { message: unknown }).message === 'string'
        ? (err as { message: string }).message
        : 'Request could not be processed.';
    return buildProblemDetails(
      status,
      status === 400 ? 'Bad Request' : 'Request Error',
      message,
      instance,
      status === 400 ? 'bad-request' : 'request-error',
    );
  }

  return buildProblemDetails(
    500,
    'Internal Server Error',
    'An unexpected internal error occurred.',
    instance,
    'internal-error',
  );
}
