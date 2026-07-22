/**
 * Drop-in replacement for the KYC pipeline's pino logger.
 *
 * The pipeline depends on pino and pino-http; Swich does not, and pulling them in
 * for four call sites is not worth the dependency. The engine only uses the level
 * methods with pino's (contextObject, message) argument order, so a console-backed
 * shim is enough — and keeps the copied service files byte-identical to upstream.
 *
 * Set KYC_LOG_LEVEL to error | warn | info | debug. Defaults to info.
 */

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const active = LEVELS[(process.env.KYC_LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

function emit(level, consoleFn, ctx, msg) {
  if (LEVELS[level] > active) return;

  // pino's signature is (obj, msg) but it also accepts a bare string, and the
  // engine uses both. Normalise rather than printing "[object Object]".
  let text = msg;
  let context = ctx;
  if (typeof ctx === 'string') {
    text = ctx;
    context = undefined;
  }

  const line = `[kyc:${level}] ${text ?? ''}`;
  if (context && Object.keys(context).length) {
    // Errors do not survive JSON.stringify — pull the useful parts out first.
    const safe = context instanceof Error
      ? { message: context.message, stack: context.stack }
      : Object.fromEntries(Object.entries(context).map(([k, v]) =>
          [k, v instanceof Error ? { message: v.message, stack: v.stack } : v]));
    let serialised;
    try {
      serialised = JSON.stringify(safe);
    } catch {
      serialised = '[uncerialisable context]'; // circular refs must not crash logging
    }
    consoleFn(line, serialised);
  } else {
    consoleFn(line);
  }
}

export const logger = {
  error: (ctx, msg) => emit('error', console.error, ctx, msg),
  warn: (ctx, msg) => emit('warn', console.warn, ctx, msg),
  info: (ctx, msg) => emit('info', console.log, ctx, msg),
  debug: (ctx, msg) => emit('debug', console.log, ctx, msg),
  child: () => logger,
};

export default logger;
