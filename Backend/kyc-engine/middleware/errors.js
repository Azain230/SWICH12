// Typed application errors + the central error handler and 404.
import { logger } from '../utils/logger.js';

export class AppError extends Error {
  constructor(message, statusCode = 500, details = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    this.isOperational = true;
  }
}

export class NotFoundError extends AppError {
  constructor(resource = 'Resource') { super(`${resource} not found`, 404); }
}

export class ValidationError extends AppError {
  constructor(message, details) { super(message, 422, details); }
}

/**
 * The field extractor (Ollama) could not be reached, timed out, or returned
 * something unparseable — so extraction DID NOT HAPPEN.
 *
 * This exists to be distinguishable from "the document genuinely has no such
 * field". Returning an empty result for an extractor outage is what caused real
 * merchants to be rejected on partial data: every LLM-derived field (father_name,
 * date_of_birth, issue_date, expiry_date) came back null while regex/derived
 * fields still populated, so the run looked successful and nobody knew the model
 * was down. Anything that catches this must fail SAFE — route to manual review,
 * never reject — the same way OllamaService.decide() already does.
 */
export class ExtractorUnavailableError extends AppError {
  constructor(message) {
    super(`Field extraction unavailable: ${message}`, 503);
    this.extractorUnavailable = true;
  }
}

export function notFound(req, res, next) {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl}`));
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  const status = err.statusCode || 500;
  if (status >= 500) logger.error({ err }, 'request failed');
  else logger.warn({ msg: err.message, status }, 'request rejected');

  res.status(status).json({
    error: err.message || 'Internal Server Error',
    details: err.details,
    ...(process.env.NODE_ENV === 'development' && status >= 500 ? { stack: err.stack } : {}),
  });
}
