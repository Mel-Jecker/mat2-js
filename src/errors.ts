export type ErrorCode = 'unsupported-format' | 'invalid-file' | 'cleaning-failed';

/** Base class of every error thrown by the library. */
export class Mat2Error extends Error {
  constructor(readonly code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The library has no cleaner for this kind of file. */
export class UnsupportedFormatError extends Mat2Error {
  override name = 'UnsupportedFormatError';
  constructor(message: string, options?: ErrorOptions) {
    super('unsupported-format', message, options);
  }
}

/** The file is corrupted, or isn't what its extension claims. */
export class InvalidFileError extends Mat2Error {
  override name = 'InvalidFileError';
  constructor(message: string, options?: ErrorOptions) {
    super('invalid-file', message, options);
  }
}

/** The file is valid, but can't be cleaned without risking a leak or damage. */
export class CleaningError extends Mat2Error {
  override name = 'CleaningError';
  constructor(message: string, options?: ErrorOptions) {
    super('cleaning-failed', message, options);
  }
}
