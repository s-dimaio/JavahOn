/**
 * hOn API connection handler for authenticated requests
 * Ported from pyhOn handler/hon.py
 */

const ConnectionHandler = require('./base');
const constants = require('../../config/constants');

class HonConnectionHandler extends ConnectionHandler {
  constructor(auth, session = null) {
    super(session, auth._debug || false);  // Pass debug flag to parent
    this._auth = auth;
    this._headers = {
      ...this._headers,
      'cognito-token': '',
      'id-token': '',
      'x-api-key': constants.API_KEY
    };
  }

  /**
   * Log debug messages (only if debug mode is enabled in auth)
   * @private
   * @param {...any} args - Arguments to log
   */
  _debugLog(...args) {
    if (this._auth && this._auth._debug) {
      console.log(...args);
    }
  }

  /**
   * Update authentication headers
   * @private
   */
  async _checkHeaders() {
    // Ensure tokens are valid
    if (!this._auth.cognitoToken || !this._auth.idToken) {
      throw new Error('Authentication required');
    }
    
    // Check if token is expiring soon and refresh if needed
    if (this._auth.tokenExpiresSoon) {
      this._debugLog('🔄 Token expiring soon, attempting refresh...');
      await this._auth.refresh();
    }
    
    // Update headers with current tokens
    this._headers['cognito-token'] = this._auth.cognitoToken;
    this._headers['id-token'] = this._auth.idToken;
  }

  /**
   * Executes an HTTP request with automatic token refresh and single retry on HTTP 401
   * @private
   * @param {Function} requestFn - Function returning the request Promise
   * @returns {Promise<Object>} HTTP response
   * @throws {Error} Original error if not 401 or if refresh/retry fails
   * @example
   * return this._requestWithRetry(() => super.get(url, config));
   */
  async _requestWithRetry(requestFn) {
    await this._checkHeaders();
    try {
      return await requestFn();
    } catch (error) {
      if (error.response?.status === 401 && (this._auth.sessionId || this._auth.refreshToken)) {
        this._debugLog('🔄 Received HTTP 401, attempting token refresh and retry...');
        const refreshed = await this._auth.refresh();
        if (refreshed) {
          this._headers['cognito-token'] = this._auth.cognitoToken;
          this._headers['id-token'] = this._auth.idToken;
          return await requestFn();
        }
      }
      throw error;
    }
  }

  /**
   * Perform GET request with auth headers
   * @public
   * @param {string} url - URL to request
   * @param {Object} [config={}] - Axios config
   * @returns {Promise<Object>} Response
   * @example
   * const res = await handler.get('https://api-iot.he.services/commands/v1/context');
   */
  async get(url, config = {}) {
    return this._requestWithRetry(() => super.get(url, config));
  }

  /**
   * Perform POST request with auth headers
   * @public
   * @param {string} url - URL to request
   * @param {Object} [data={}] - Data to send
   * @param {Object} [config={}] - Axios config
   * @returns {Promise<Object>} Response
   * @example
   * const res = await handler.post('https://api-iot.he.services/unified-api/v1/view/appliance-list', {});
   */
  async post(url, data = {}, config = {}) {
    return this._requestWithRetry(() => super.post(url, data, config));
  }

  /**
   * Perform PUT request with auth headers
   * @public
   * @param {string} url - URL to request
   * @param {Object} [data={}] - Data to send
   * @param {Object} [config={}] - Axios config
   * @returns {Promise<Object>} Response
   * @example
   * const res = await handler.put('https://api-iot.he.services/notification/v1/read', {});
   */
  async put(url, data = {}, config = {}) {
    return this._requestWithRetry(() => super.put(url, data, config));
  }

  /**
   * Perform DELETE request with auth headers
   * @public
   * @param {string} url - URL to request
   * @param {Object} [config={}] - Axios config
   * @returns {Promise<Object>} Response
   * @example
   * const res = await handler.delete('https://api-iot.he.services/resource/1');
   */
  async delete(url, config = {}) {
    return this._requestWithRetry(() => super.delete(url, config));
  }
}

module.exports = HonConnectionHandler;