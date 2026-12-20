export class DomainValidationError extends Error {
  public readonly code: string;
  public readonly field?: string;

  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = 'DomainValidationError';
    this.code = code;
    this.field = field;
  }
}
