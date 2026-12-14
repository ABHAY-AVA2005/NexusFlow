/**
 * 404 Not Found Middleware
 * Catches any request that does not match any registered routes
 */
const notFoundHandler = (req, res, next) => {
  res.status(404).json({
    status: 'error',
    message: `Resource not found: ${req.method} ${req.originalUrl}`
  });
};

/**
 * Global Error Handler Middleware
 * Catches unhandled errors and returns structured JSON responses
 */
const errorHandler = (err, req, res, next) => {
  const isDev = process.env.NODE_ENV !== 'production';

  // 1. Handle malformed JSON bodies from express.json()
  if (
    err.type === 'entity.parse.failed' ||
    (err instanceof SyntaxError && err.status === 400 && 'body' in err)
  ) {
    return res.status(400).json({
      status: 'error',
      message: 'Malformed JSON payload in request body.',
      ...(isDev && { stack: err.stack })
    });
  }

  // 2. Handle Mongoose CastError (invalid parameter or field type)
  if (err.name === 'CastError') {
    const fieldName = err.path || 'field';
    return res.status(400).json({
      status: 'error',
      message: `Invalid value provided for "${fieldName}".`,
      ...(isDev && { stack: err.stack })
    });
  }

  // 3. Handle Mongoose ValidationError
  if (err.name === 'ValidationError') {
    const messages = Object.values(err.errors || {}).map((item) => item.message);
    return res.status(400).json({
      status: 'error',
      message: err.message || 'Validation failed.',
      ...(messages.length > 0 && { errors: messages }),
      ...(isDev && { stack: err.stack })
    });
  }

  // 4. Preserve explicit HTTP error status codes; default to 500
  let statusCode = res.statusCode !== 200
    ? res.statusCode
    : (err.statusCode || err.status || 500);

  if (typeof statusCode !== 'number' || statusCode < 400 || statusCode > 599) {
    statusCode = 500;
  }

  return res.status(statusCode).json({
    status: 'error',
    message: (!isDev && statusCode >= 500)
      ? 'Internal Server Error'
      : (err.message || 'Internal Server Error'),
    ...(isDev && { stack: err.stack })
  });
};

module.exports = {
  notFoundHandler,
  errorHandler
};
