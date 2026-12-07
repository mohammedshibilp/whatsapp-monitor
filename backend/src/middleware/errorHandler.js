const config = require('../config/env');
const { redactUrl } = require('../utils/redactUrl');

/**
 * Handle 404 - Route Not Found
 */
function notFoundHandler(req, res, next) {
  res.status(404).json({
    success: false,
    message: `Resource not found: ${req.method} ${redactUrl(req.originalUrl)}`,
  });
}

/**
 * Global Error Handler Middleware
 */
function errorHandler(err, req, res, next) {
  const rawStatus = err.statusCode || (res.statusCode >= 400 ? res.statusCode : 500);
  const statusCode = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  const message = err.message || 'Internal Server Error';

  console.error(`[Error] ${req.method} ${redactUrl(req.originalUrl)} -`, err);

  res.status(statusCode).json({
    success: false,
    message,
    ...(config.env === 'development' && { stack: err.stack }),
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};

