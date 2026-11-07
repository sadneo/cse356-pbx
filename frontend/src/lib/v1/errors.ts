/** Domain error mapped to an HTTP status by the `/api/v1` router. */
export class ServiceError extends Error {
  readonly status: number;
  readonly fields?: Record<string, string>;

  constructor(status: number, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.fields = fields;
  }
}

export function notFound(message = "Not found"): ServiceError {
  return new ServiceError(404, message);
}

export function conflict(message: string, fields?: Record<string, string>): ServiceError {
  return new ServiceError(409, message, fields);
}

export function badRequest(message: string, fields?: Record<string, string>): ServiceError {
  return new ServiceError(400, message, fields);
}

export function forbidden(message = "Not allowed"): ServiceError {
  return new ServiceError(403, message);
}
