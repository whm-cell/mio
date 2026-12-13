export class ApplicationError<Code extends string = string> extends Error {
  readonly code: Code;
  readonly publicMessage?: string;

  constructor(code: Code, message: string = code, options?: { publicMessage?: string }) {
    super(message);
    this.code = code;
    if (options?.publicMessage !== undefined) this.publicMessage = options.publicMessage;
  }

  toPublicError(): { code: string; message: string } {
    return { code: this.code, message: this.publicMessage ?? this.code };
  }
}

export class HttpError<Code extends string = string> extends ApplicationError<Code> {
  readonly status: number;

  constructor(
    status: number,
    code: Code,
    message: string = code,
    options?: { publicMessage?: string },
  ) {
    super(code, message, options);
    this.status = status;
  }
}
