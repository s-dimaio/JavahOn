/**
 * Custom exception classes for hOn library
 * Provides specialized error types for authentication and API operations
 * Ported from pyhOn exceptions.py
 * @module utils/exceptions
 */

/**
 * Error thrown when authentication fails
 * @class
 * @extends Error
 * @example
 * throw new HonAuthenticationError('Invalid credentials');
 */
class HonAuthenticationError extends Error {
  /**
   * Creates a new authentication error
   * @public
   * @param {string} [message='Authentication failed'] - Error message
   */
  constructor(message = 'Authentication failed') {
    super(message);
    this.name = 'HonAuthenticationError';
  }
}

/**
 * Error indicating that authentication is not needed (already authenticated)
 * @class
 * @extends Error
 * @example
 * throw new HonNoAuthenticationNeeded('Already logged in');
 */
class HonNoAuthenticationNeeded extends Error {
  /**
   * Creates a new no-authentication-needed error
   * @public
   * @param {string} [message='No authentication needed - already authenticated'] - Error message
   */
  constructor(message = 'No authentication needed - already authenticated') {
    super(message);
    this.name = 'HonNoAuthenticationNeeded';
  }
}

/**
 * Error thrown when no session is available
 * @class
 * @extends Error
 * @example
 * if (!session) throw new NoSessionException();
 */
class NoSessionException extends Error {
  /**
   * Creates a new no-session exception
   * @public
   * @param {string} [message='No session available'] - Error message
   */
  constructor(message = 'No session available') {
    super(message);
    this.name = 'NoSessionException';
  }
}

/**
 * Error thrown when authentication data is missing
 * @class
 * @extends Error
 * @example
 * throw new NoAuthenticationException('Token missing');
 */
class NoAuthenticationException extends Error {
  /**
   * Creates a new no-authentication exception
   * @public
   * @param {string} [message='No authentication available'] - Error message
   */
  constructor(message = 'No authentication available') {
    super(message);
    this.name = 'NoAuthenticationException';
  }
}

/**
 * General API error for failed API requests
 * @class
 * @extends Error
 * @example
 * throw new ApiError('Failed to fetch appliances');
 */
class ApiError extends Error {
  /**
   * Creates a new API error
   * @public
   * @param {string} [message='API error occurred'] - Error message
   */
  constructor(message = 'API error occurred') {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Error thrown when the hOn account password has expired and must be changed
 * @class
 * @extends HonAuthenticationError
 * @example
 * throw new HonPasswordExpiredError();
 */
class HonPasswordExpiredError extends HonAuthenticationError {
  /**
   * Creates a new password-expired authentication error
   * @public
   * @param {string} [message='Your hOn password has expired. Please change it in the official hOn app and try again.'] - Error message
   */
  constructor(message = 'Your hOn password has expired. Please change it in the official hOn app and try again.') {
    super(message);
    this.name = 'HonPasswordExpiredError';
    this.code = 'PASSWORD_EXPIRED';
  }
}

/**
 * Transient network error codes used to distinguish temporary connectivity
 * failures from permanent authentication or HTTP rejection errors.
 * @private
 * @type {Set<string>}
 */
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'EPIPE'
]);

/**
 * Formats any error object into a non-empty, human-readable diagnostic string.
 * Handles Node.js 20+ AggregateError (e.g., ETIMEDOUT from Happy Eyeballs)
 * where error.message is an empty string and details live in error.errors.
 * @public
 * @param {Error|AggregateError|string|null|undefined} error - Error instance or value to format
 * @returns {string} Non-empty diagnostic error description
 * @example
 * const text = formatError(aggregateTimeoutErr);
 * // "ETIMEDOUT (connect ETIMEDOUT 52.16.0.1:443; connect ETIMEDOUT 2a05:d018::1:443)"
 */
function formatError(error) {
  if (!error) {
    return 'Unknown error';
  }

  if (typeof error === 'string') {
    return error || 'Unknown error';
  }

  if (Array.isArray(error.errors) && error.errors.length > 0) {
    const uniqueDetails = [];
    for (const inner of error.errors) {
      const detail = inner && (inner.message || inner.code || String(inner));
      if (detail && !uniqueDetails.includes(detail)) {
        uniqueDetails.push(detail);
      }
    }

    const prefix = error.code || error.name || 'AggregateError';
    const detailSuffix = uniqueDetails.length > 0 ? ` (${uniqueDetails.join('; ')})` : '';
    if (error.message) {
      return `${prefix}: ${error.message}${detailSuffix}`;
    }
    return `${prefix}${detailSuffix}`;
  }

  if (error.message) {
    if (error.code && !String(error.message).includes(String(error.code))) {
      return `[${error.code}] ${error.message}`;
    }
    return String(error.message);
  }

  if (error.code) {
    return String(error.code);
  }

  return error.name || String(error);
}

/**
 * Determines whether an error represents a transient network or transport
 * failure rather than an explicit HTTP rejection from the server.
 * @public
 * @param {Error|AggregateError|Object|null|undefined} error - Error to inspect
 * @returns {boolean} True if the error is a transient network/connectivity error
 * @example
 * if (isNetworkError(auth.lastRefreshError)) {
 *   // Schedule retry instead of forcing re-login
 * }
 */
function isNetworkError(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }

  // If the server returned an HTTP status (e.g. 400, 401, 403), it is not a network outage
  if (error.response && typeof error.response.status === 'number') {
    return false;
  }

  if (error.code && TRANSIENT_NETWORK_ERROR_CODES.has(String(error.code).toUpperCase())) {
    return true;
  }

  if (Array.isArray(error.errors) && error.errors.some((inner) => isNetworkError(inner))) {
    return true;
  }

  if (error.cause && isNetworkError(error.cause)) {
    return true;
  }

  if (typeof error.message === 'string' && /timeout|timed out|etimedout|econnreset|enotfound|network error/i.test(error.message)) {
    return true;
  }

  return false;
}

module.exports = {
  HonAuthenticationError,
  HonPasswordExpiredError,
  HonNoAuthenticationNeeded,
  NoSessionException,
  NoAuthenticationException,
  ApiError,
  formatError,
  isNetworkError
};