export class AppError extends Error {
  constructor(
    message,
    statusCode = 500,
    details = null,
    code = "APPLICATION_ERROR",
  ) {
    super(message);

    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.details = details;
    this.code = code;
    this.isOperational = true;

    Error.captureStackTrace?.(this, this.constructor);
  }
}