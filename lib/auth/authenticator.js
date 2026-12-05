/**
 * Main authentication class for hOn
 * Handles OAuth2 + AWS Cognito authentication flow
 * Ported from pyhOn auth.py
 * @module auth/authenticator
 */

const axios = require('axios');
const cheerio = require('cheerio');
const { URL, URLSearchParams } = require('url');
const { EventEmitter } = require('events');
const constants = require('../config/constants');
const { generateNonce, generatePkcePair } = require('../utils/crypto');
const { 
  HonAuthenticationError,
  HonPasswordExpiredError,
  HonNoAuthenticationNeeded,
  formatError,
  isNetworkError
} = require('../utils/exceptions');
const HonDevice = require('./device');
const HonAuthConnectionHandler = require('../api/handlers/auth');

/**
 * Container for login form data
 * @class
 * @private
 */
class HonLoginData {
  /**
   * Creates a new login data container
   * @private
   */
  constructor() {
    this.url = '';
    this.email = '';
    this.password = '';
    this.fwUid = '';
    this.loaded = null;
  }
}

/**
 * Container for authentication tokens
 * @class
 * @private
 */
class HonAuthData {
  /**
   * Creates a new authentication data container
   * @private
   */
  constructor() {
    this.accessToken = '';
    this.refreshToken = '';
    this.cognitoToken = '';
    this.idToken = '';
    this.sessionId = '';
  }
}

/**
 * Main authentication class for hOn API
 * Implements complete OAuth2 + AWS Cognito authentication flow
 * Extends EventEmitter to notify when tokens are generated/updated
 * @class
 * @extends EventEmitter
 * @fires HonAuth#tokens
 * @example
 * const auth = new HonAuth(null, 'email@example.com', 'password');
 * 
 * // Listen for token events
 * auth.on('tokens', (tokens) => {
 *   console.log('Tokens received:', tokens);
 *   // Save tokens to file or database
 * });
 * 
 * await auth.authenticate();
 * console.log('Cognito Token:', auth.cognitoToken);
 */
class HonAuth extends EventEmitter {
  /**
   * Creates a new HonAuth instance
   * @public
   * @param {Object} [session=null] - Axios session instance (creates new if not provided)
   * @param {string} email - User email for authentication
   * @param {string} password - User password for authentication
   * @param {HonDevice} [device=null] - Device info (creates default if not provided)
   * @param {boolean} [debug=false] - Enable debug logging (console.log output)
   * @example
   * // With default session and device
   * const auth = new HonAuth(null, 'user@email.com', 'myPassword');
   * 
   * // With custom session
   * const customSession = axios.create({ timeout: 60000 });
   * const auth = new HonAuth(customSession, 'user@email.com', 'myPassword');
   * 
   * // With debug logging enabled
   * const auth = new HonAuth(null, 'user@email.com', 'myPassword', null, true);
   */
  constructor(session, email, password, device, debug = false) {
    super();
    this._debug = debug;
    this._session = session || axios.create({
      timeout: 30000,
      withCredentials: true
    });
    this._request = new HonAuthConnectionHandler(this._session, debug);

    this._loginData = new HonLoginData();
    this._loginData.email = email;
    this._loginData.password = password;
    this._device = device || new HonDevice();
    this._expires = new Date();
    this._tokenExpiresAt = null;
    this._cognitoExpiresAt = null;
    this._lastRefreshError = null;
    this._auth = new HonAuthData();
  }

  /**
   * Log debug messages (only if debug mode is enabled)
   * @private
   * @param {...any} args - Arguments to log
   */
  _debugLog(...args) {
    if (this._debug) {
      console.log(...args);
    }
  }

  /**
   * Gets the AWS Cognito authentication token
   * @public
   * @returns {string} Cognito token for API requests
   * @example
   * const token = auth.cognitoToken;
   * // Use token in API headers
   */
  get cognitoToken() {
    return this._auth.cognitoToken;
  }

  /**
   * Gets the device information
   * @public
   * @returns {HonDevice} Device information
   */
  get device() {
    return this._device;
  }

  /**
   * Gets the OpenID Connect ID token
   * @public
   * @returns {string} ID token from OAuth flow
   * @example
   * const idToken = auth.idToken;
   */
  get idToken() {
    return this._auth.idToken;
  }

  /**
   * Gets the OAuth2 access token
   * @public
   * @returns {string} Access token for API authorization
   * @example
   * const accessToken = auth.accessToken;
   */
  get accessToken() {
    return this._auth.accessToken;
  }

  /**
   * Gets the OAuth2 refresh token
   * Used to renew access token without re-authentication
   * @public
   * @returns {string} Refresh token
   * @example
   * const refreshToken = auth.refreshToken;
   * await auth.refresh(refreshToken);
   */
  get refreshToken() {
    return this._auth.refreshToken;
  }

  /**
   * Gets the last error encountered during token refresh, if any.
   * Useful for distinguishing transient network outages from rejected sessions.
   * @public
   * @returns {Error|AggregateError|null} Last refresh error or null
   * @example
   * if (!await auth.refresh() && isNetworkError(auth.lastRefreshError)) {
   *   console.log('Temporary network failure during refresh');
   * }
   */
  get lastRefreshError() {
    return this._lastRefreshError;
  }

  /**
   * Gets the CIAM authentication session ID
   * Used to refresh tokens via the Headless CIAM endpoint
   * @public
   * @returns {string} CIAM session ID
   * @example
   * const sessionId = auth.sessionId;
   * await auth.refresh('', sessionId);
   */
  get sessionId() {
    return this._auth.sessionId;
  }

  /**
   * Decodes the JSON payload of a JWT token without verifying its signature
   * @private
   * @param {string} token - JWT string to decode
   * @returns {Object|null} Decoded payload object or null if invalid
   * @example
   * const payload = this._decodeJwtPayload(auth.idToken);
   */
  _decodeJwtPayload(token) {
    if (!token || typeof token !== 'string') {
      return null;
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }
    try {
      const json = Buffer.from(parts[1], 'base64url').toString('utf8');
      return JSON.parse(json);
    } catch (error) {
      return null;
    }
  }

  /**
   * Updates internal expiration timestamps from JWT token claims
   * Falls back to configured hours when token payloads are not JWTs
   * @private
   * @returns {void}
   * @example
   * this._updateTokenExpirations();
   */
  _updateTokenExpirations() {
    const idPayload = this._decodeJwtPayload(this._auth.idToken);
    if (idPayload && typeof idPayload.exp === 'number') {
      this._tokenExpiresAt = new Date(idPayload.exp * 1000);
      const iatMs = typeof idPayload.iat === 'number' ? idPayload.iat * 1000 : this._expires.getTime();
      this._auth.expiresIn = Math.max(0, Math.floor((this._tokenExpiresAt.getTime() - iatMs) / 1000));
    } else {
      this._tokenExpiresAt = new Date(
        this._expires.getTime() + (constants.TOKEN_EXPIRES_AFTER_HOURS * 60 * 60 * 1000)
      );
    }

    const cognitoPayload = this._decodeJwtPayload(this._auth.cognitoToken);
    if (cognitoPayload && typeof cognitoPayload.exp === 'number') {
      this._cognitoExpiresAt = new Date(cognitoPayload.exp * 1000);
    } else {
      this._cognitoExpiresAt = null;
    }
  }

  /**
   * Check if token has expired based on specified hours
   * @private
   * @param {number} hours - Hours to check against expiration time
   * @returns {boolean} True if token has expired
   */
  _checkTokenExpiration(hours) {
    const now = new Date();
    const expiryTime = new Date(this._expires.getTime() + (hours * 60 * 60 * 1000));
    return now >= expiryTime;
  }

  /**
   * Checks if the authentication token has expired
   * @public
   * @returns {boolean} True if token is expired
   * @example
   * if (auth.tokenIsExpired) {
   *   await auth.refresh();
   * }
   */
  get tokenIsExpired() {
    if (this._tokenExpiresAt) {
      return Date.now() >= this._tokenExpiresAt.getTime();
    }
    return this._checkTokenExpiration(constants.TOKEN_EXPIRES_AFTER_HOURS);
  }

  /**
   * Checks if the token will expire soon (warning threshold)
   * Accounts for both 15-minute Cognito JWT expiry and 8-hour ID token expiry
   * @public
   * @returns {boolean} True if token expires soon
   * @example
   * if (auth.tokenExpiresSoon) {
   *   console.log('Token expiring soon, consider refreshing');
   * }
   */
  get tokenExpiresSoon() {
    const now = Date.now();
    if (this._cognitoExpiresAt && now >= (this._cognitoExpiresAt.getTime() - 60 * 1000)) {
      return true;
    }
    if (this._tokenExpiresAt && now >= (this._tokenExpiresAt.getTime() - 5 * 60 * 1000)) {
      return true;
    }
    return this._checkTokenExpiration(constants.TOKEN_EXPIRE_WARNING_HOURS);
  }

  /**
   * Logs authentication errors with request history
   * @private
   * @param {Object} response - Axios response object
   * @param {boolean} [fail=true] - Whether to throw error after logging
   * @throws {HonAuthenticationError} If fail is true
   */
  async _errorLogger(response, fail = true) {
    let output = 'hOn Authentication Error\n';
    
    for (let i = 0; i < this._request.calledUrls.length; i++) {
      const [status, url] = this._request.calledUrls[i];
      output += ` ${String(i + 1).padStart(2)} ${status} - ${url}\n`;
    }
    
    output += `ERROR - ${response.status} - ${response.config.url}\n`;
    output += `${'='.repeat(15)} Response ${'='.repeat(15)}\n${response.data}\n${'='.repeat(40)}`;
    
    console.error(output);
    
    if (fail) {
      throw new HonAuthenticationError("Can't login");
    }
  }

  /**
   * Generates a cryptographic nonce for OAuth2 requests
   * @private
   * @static
   * @returns {string} Formatted nonce string in UUID format
   */
  static _generateNonce() {
    return generateNonce();
  }

  /**
   * Loads the login page and extracts necessary authentication data
   * @private
   * @returns {Promise<boolean>} True if login page loaded successfully
   * @throws {HonAuthenticationError} If login page cannot be loaded
   */
  async _loadLogin() {
    const loginUrl = await this._introduce();
    const finalUrl = await this._handleRedirects(loginUrl);
    return await this._loginUrl(finalUrl);
  }

  /**
   * Initializes OAuth flow and retrieves login URL
   * @private
   * @returns {Promise<string>} The login URL to use for authentication
   * @throws {HonAuthenticationError} If OAuth initialization fails
   * @throws {HonNoAuthenticationNeeded} If already authenticated
   */
  async _introduce() {
    // Build redirect URI exactly as Python does
    const redirectUri = encodeURIComponent(`${constants.APP}://mobilesdk/detect/oauth/done`);
    
    // Build params object
    const params = {
      response_type: 'token+id_token',
      client_id: constants.CLIENT_ID,
      redirect_uri: redirectUri,
      display: 'touch',
      scope: 'api openid refresh_token web',
      nonce: HonAuth._generateNonce()
    };

    // Manually build query string like Python does
    const paramsEncode = Object.entries(params)
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    
    const url = `${constants.AUTH_API}/services/oauth2/authorize/expid_Login?${paramsEncode}`;

    this._debugLog('🔗 OAuth URL:', url.substring(0, 100) + '...');

    try {
      const response = await this._request.get(url);
      const text = response.data;
      this._expires = new Date();

      // Check if already authenticated
      if (text.includes('oauth/done#access_token=')) {
        this._parseTokenData(text);
        throw new HonNoAuthenticationNeeded();
      }

      // Extract login URL from response
      const loginUrlMatches = text.match(/(?:url|href)\s*=\s*'(.+?)'/);
      if (!loginUrlMatches) {
        console.error('❌ Failed to extract login URL from response');
        console.error('Response preview:', text.substring(0, 500));
        await this._errorLogger(response);
      }

      let loginUrl = loginUrlMatches[1];
      
      // Handle new login page format
      if (loginUrl.startsWith('/NewhOnLogin')) {
        loginUrl = `${constants.AUTH_API}/s/login${loginUrl}`;
      }

      this._debugLog('✅ Login URL extracted:', loginUrl.substring(0, 100) + '...');
      return loginUrl;
    } catch (error) {
      if (error instanceof HonNoAuthenticationNeeded) {
        throw error;
      }
      
      // More detailed error logging
      if (error.response) {
        console.error('❌ Server responded with:', error.response.status);
        console.error('Response data:', error.response.data?.substring(0, 500) || 'No data');
        console.error('Response headers:', error.response.headers);
      }
      
      throw new HonAuthenticationError(`Failed to get login URL: ${error.message}`);
    }
  }

  /**
   * Handles manual HTTP redirects
   * @private
   * @param {string} url - URL to follow
   * @returns {Promise<string>} Final redirected URL
   */
  async _manualRedirect(url) {
    try {
      const response = await this._request.get(url, {
        maxRedirects: 0,
        validateStatus: status => status < 400
      });
      
      const location = response.headers.location;
      return location || url;
    } catch (error) {
      if (error.response && error.response.status >= 300 && error.response.status < 400) {
        return error.response.headers.location || url;
      }
      return url;
    }
  }

  /**
   * Handles the redirect chain during authentication
   * @private
   * @param {string} loginUrl - Initial login URL
   * @returns {Promise<string>} Final login URL with system parameters
   */
  async _handleRedirects(loginUrl) {
    const redirect1 = await this._manualRedirect(loginUrl);
    const redirect2 = await this._manualRedirect(redirect1);
    return `${redirect2}&System=IoT_Mobile_App&RegistrationSubChannel=hOn`;
  }

  /**
   * Loads the login page and extracts form data (fwuid and loaded context)
   * @private
   * @param {string} loginUrl - Login page URL
   * @returns {Promise<boolean>} True if form data extracted successfully
   * @throws {HonAuthenticationError} If login page cannot be loaded
   */
  async _loginUrl(loginUrl) {
    const headers = {
      'user-agent': constants.USER_AGENT
    };

    try {
      const response = await this._request.get(loginUrl, { headers });
      const text = response.data;

      // Extract fwuid and loaded data using regex
      const contextMatch = text.match(/"fwuid":"(.*?)","loaded":(\{.*?\})/);
      if (contextMatch) {
        const [, fwUid, loadedStr] = contextMatch;
        this._loginData.fwUid = fwUid;
        this._loginData.loaded = JSON.parse(loadedStr);
        this._loginData.url = loginUrl.replace(constants.AUTH_API, '');
        return true;
      }

      await this._errorLogger(response);
      return false;
    } catch (error) {
      throw new HonAuthenticationError(`Failed to load login page: ${error.message}`);
    }
  }

  /**
   * Performs login with user credentials
   * Submits email and password to the authentication server
   * @private
   * @returns {Promise<string>} Success URL containing OAuth redirect
   * @throws {HonAuthenticationError} If login fails
   */
  async _login() {
    const startUrlParts = this._loginData.url.split('startURL=');
    const startUrl = decodeURIComponent(startUrlParts[startUrlParts.length - 1]).split('%3D')[0];

    const action = {
      id: '79;a',
      descriptor: 'apex://LightningLoginCustomController/ACTION$login',
      callingDescriptor: 'markup://c:loginForm',
      params: {
        username: this._loginData.email,
        password: this._loginData.password,
        startUrl: startUrl
      }
    };

    const data = {
      message: { actions: [action] },
      'aura.context': {
        mode: 'PROD',
        fwuid: this._loginData.fwUid,
        app: 'siteforce:loginApp2',
        loaded: this._loginData.loaded,
        dn: [],
        globals: {},
        uad: false
      },
      'aura.pageURI': this._loginData.url,
      'aura.token': null
    };

    const params = {
      r: '3',
      'other.LightningLoginCustom.login': '1'
    };
    
    // Build form data manually like Python does: k=quote(json.dumps(v))
    const formDataParts = [];
    for (const [key, value] of Object.entries(data)) {
      const jsonValue = JSON.stringify(value);
      const encodedValue = encodeURIComponent(jsonValue);
      formDataParts.push(`${key}=${encodedValue}`);
    }
    const formDataString = formDataParts.join('&');

    // Build query string manually
    const paramsString = Object.entries(params)
      .map(([k, v]) => `${k}=${v}`)
      .join('&');

    this._debugLog('📮 Sending login POST to:', `${constants.AUTH_API}/s/sfsites/aura?${paramsString}`);
    this._debugLog('📦 Form data length:', formDataString.length);

    try {
      const response = await this._request.post(
        `${constants.AUTH_API}/s/sfsites/aura?${paramsString}`,
        formDataString,
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          }
        }
      );

      this._debugLog('📤 Login response status:', response.status);
      this._debugLog('📦 Login response data type:', typeof response.data);
      this._debugLog('📦 Login response preview:', JSON.stringify(response.data).substring(0, 200));

      if (response.status === 200) {
        try {
          const result = response.data;
          this._debugLog('🔍 Result structure:', Object.keys(result));
          
          if (result.events && result.events[0] && result.events[0].attributes && result.events[0].attributes.values) {
            const url = result.events[0].attributes.values.url;
            this._debugLog('✅ Login successful, extracted URL:', url.substring(0, 100) + '...');
            return url;
          } else {
            console.error('❌ Unexpected response structure:', JSON.stringify(result, null, 2));
          }
        } catch (error) {
          console.error('❌ Error parsing response:', error.message);
        }
      }

      await this._errorLogger(response);
      return '';
    } catch (error) {
      throw new HonAuthenticationError(`Login failed: ${error.message}`);
    }
  }

  /**
   * Parses authentication tokens from response text
   * Extracts access_token, refresh_token, and id_token from URL fragments
   * @private
   * @param {string} text - Response text containing tokens in URL format
   * @returns {boolean} True if all tokens were successfully extracted
   */
  _parseTokenData(text) {
    const accessTokenMatch = text.match(/access_token=(.*?)&/);
    const refreshTokenMatch = text.match(/refresh_token=(.*?)&/);
    const idTokenMatch = text.match(/id_token=(.*?)&/);

    if (accessTokenMatch) {
      this._auth.accessToken = accessTokenMatch[1];
    }
    if (refreshTokenMatch) {
      this._auth.refreshToken = decodeURIComponent(refreshTokenMatch[1]);
    }
    if (idTokenMatch) {
      this._auth.idToken = idTokenMatch[1];
    }

    return !!(accessTokenMatch && refreshTokenMatch && idTokenMatch);
  }

  /**
   * Checks whether the HTTP response requires a mandatory password change on Salesforce
   * @private
   * @param {Object} response - Axios HTTP response object
   * @returns {boolean} True if the response represents a forced password change page
   * @example
   * if (this._isPasswordChangeRequired(response)) {
   *   throw new HonPasswordExpiredError();
   * }
   */
  _isPasswordChangeRequired(response) {
    if (!response) {
      return false;
    }

    const responseUrl = String(response.request?.res?.responseUrl || response.config?.url || '');
    if (
      responseUrl.includes('/_ui/system/security/ChangePassword') ||
      responseUrl.includes('setupid=ChangePassword')
    ) {
      return true;
    }

    if (typeof response.data === 'string') {
      return (
        response.data.includes('/_ui/system/security/ChangePassword') ||
        response.data.includes('value="ChangePassword"') ||
        response.data.includes('Identity.ChangePasswordRequirements')
      );
    }

    return false;
  }

  /**
   * Retrieves OAuth tokens from the success callback URL
   * @private
   * @param {string} url - OAuth success URL
   * @returns {Promise<boolean>} True if tokens retrieved successfully
   * @throws {HonPasswordExpiredError} If hOn requires a mandatory password change
   * @throws {HonAuthenticationError} If token retrieval fails
   * @example
   * const ok = await this._getToken(successUrl);
   */
  async _getToken(url) {
    try {
      // Debug: check cookies before request
      if (this._request._session._cookieJar) {
        const cookies = await this._request._session._cookieJar.getCookies(url);
        this._debugLog(`🔍 Cookies in jar before _getToken GET: ${cookies.length} cookies`);
        cookies.forEach(c => this._debugLog(`   - ${c.key}=${c.value.substring(0, 30)}...`));
      }
      
      let response = await this._request.get(url);
      
      if (response.status !== 200) {
        await this._errorLogger(response);
        return false;
      }

      if (this._isPasswordChangeRequired(response)) {
        throw new HonPasswordExpiredError();
      }

      let urlMatches = response.data.match(/href\s*=\s*["'](.+?)["']/);
      if (!urlMatches) {
        await this._errorLogger(response);
        return false;
      }

      // Handle ProgressiveLogin
      if (urlMatches[0].includes('ProgressiveLogin')) {
        response = await this._request.get(urlMatches[1]);
        if (response.status !== 200) {
          await this._errorLogger(response);
          return false;
        }
        if (this._isPasswordChangeRequired(response)) {
          throw new HonPasswordExpiredError();
        }
        urlMatches = response.data.match(/href\s*=\s*["'](.*?)["']/);
        if (!urlMatches) {
          await this._errorLogger(response);
          return false;
        }
      }

      // Build final URL - check if it's already absolute
      let finalUrl = urlMatches[1];
      if (!finalUrl.startsWith('http')) {
        finalUrl = constants.AUTH_API + finalUrl;
      }
      
      this._debugLog('🔗 Getting tokens from:', finalUrl.substring(0, 100) + '...');
      response = await this._request.get(finalUrl);
      
      if (response.status !== 200) {
        await this._errorLogger(response);
        return false;
      }

      if (this._isPasswordChangeRequired(response)) {
        throw new HonPasswordExpiredError();
      }

      if (!this._parseTokenData(response.data)) {
        await this._errorLogger(response);
        return false;
      }

      return true;
    } catch (error) {
      if (error instanceof HonPasswordExpiredError) {
        throw error;
      }
      throw new HonAuthenticationError(`Failed to get tokens: ${error.message}`);
    }
  }

  /**
   * Authenticates with hOn API using the ID token
   * Exchanges ID token for AWS Cognito token
   * @private
   * @returns {Promise<boolean>} True if API authentication successful
   * @throws {HonAuthenticationError} If API authentication fails or no cognito token received
   */
  async _apiAuth() {
    const headers = {
      'id-token': this._auth.idToken
    };
    
    const data = this._device.get();

    try {
      const response = await this._request.post(
        `${constants.API_URL}/auth/v1/login`,
        data,
        { headers }
      );

      const jsonData = response.data;
      this._auth.cognitoToken = jsonData.cognitoUser?.Token || '';
      
      if (!this._auth.cognitoToken) {
        console.error(jsonData);
        throw new HonAuthenticationError('No cognito token received');
      }

      // Emit tokens event
      this._emitTokens();

      return true;
    } catch (error) {
      throw new HonAuthenticationError(`API authentication failed: ${error.message}`);
    }
  }

  /**
   * Initiates Headless CIAM PKCE authorization with user credentials
   * @private
   * @param {string} codeChallenge - S256 PKCE code challenge
   * @returns {Promise<string>} CIAM session ID for token exchange
   * @throws {HonPasswordExpiredError} If CIAM reports an expired password
   * @throws {HonAuthenticationError} If authorization fails or session_id is missing
   * @example
   * const sessionId = await this._ciamAuthorize(codeChallenge);
   */
  async _ciamAuthorize(codeChallenge) {
    if (!this._loginData.email || !this._loginData.password) {
      throw new HonAuthenticationError('Missing email or password');
    }

    const url = `${constants.CIAM_URL}/authorize`;
    this._debugLog('🔗 CIAM authorize request:', url);

    try {
      const response = await this._session.get(url, {
        params: {
          username: this._loginData.email,
          password: this._loginData.password,
          code_challenge: codeChallenge
        },
        headers: {
          Accept: 'application/json, text/plain, */*'
        }
      });

      const sessionId = response.data?.session_id;
      if (!sessionId) {
        throw new HonAuthenticationError('Missing session_id in CIAM authorize response');
      }

      this._debugLog('✅ CIAM authorize succeeded, session_id acquired');
      return sessionId;
    } catch (error) {
      if (error instanceof HonAuthenticationError) {
        throw error;
      }

      const errData = error.response?.data;
      const errText = typeof errData === 'string' ? errData : JSON.stringify(errData || '');
      if (errText.includes('PASSWORD_EXPIRED') || errText.includes('ChangePassword')) {
        throw new HonPasswordExpiredError();
      }

      const errCode = (typeof errData === 'object' && errData !== null) ? (errData.code || errData.error || '') : '';
      const rawMsg = (typeof errData === 'object' && errData !== null)
        ? (errData.message || errData.error_description || '')
        : '';
      const errMsg = rawMsg || formatError(error);
      const detail = errCode && errMsg && !String(errMsg).includes(errCode)
        ? `${errCode}: ${errMsg}`
        : (errMsg || errCode || 'CIAM authorize failed');

      throw new HonAuthenticationError(`CIAM authorize failed: ${detail}`);
    }
  }

  /**
   * Exchanges a CIAM session ID and PKCE verifier for hOn OAuth/Cognito tokens
   * @private
   * @param {string} sessionId - Session ID returned by _ciamAuthorize()
   * @param {string} codeVerifier - Plain PKCE code verifier matching the challenge
   * @returns {Promise<Object>} Full CIAM token response payload
   * @throws {HonAuthenticationError} If token exchange fails or tokens are missing
   * @example
   * const tokenResponse = await this._ciamGetToken(sessionId, codeVerifier);
   */
  async _ciamGetToken(sessionId, codeVerifier) {
    const url = `${constants.CIAM_URL}/token`;
    this._debugLog('🔗 CIAM token exchange:', url);

    try {
      const response = await this._session.post(
        url,
        {
          session_id: sessionId,
          code_verifier: codeVerifier
        },
        {
          headers: {
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/json;charset=utf-8'
          }
        }
      );

      const tokens = response.data?.tokens || {};
      if (!tokens.id_token || !tokens.cognito_token) {
        throw new HonAuthenticationError('Missing tokens in CIAM token response');
      }

      this._expires = new Date();
      this._auth.accessToken = tokens.access_token || '';
      this._auth.idToken = tokens.id_token;
      this._auth.refreshToken = tokens.refresh_token || '';
      this._auth.cognitoToken = tokens.cognito_token;
      this._auth.sessionId = sessionId;

      this._updateTokenExpirations();
      this._debugLog('✅ CIAM tokens acquired successfully');
      return response.data;
    } catch (error) {
      if (error instanceof HonAuthenticationError) {
        throw error;
      }
      throw new HonAuthenticationError(`CIAM token exchange failed: ${formatError(error)}`);
    }
  }

  /**
   * Registers the authenticated mobile device metadata with hOn auth/v2/login (best-effort)
   * @private
   * @returns {Promise<void>}
   * @example
   * await this._ciamRegisterDevice();
   */
  async _ciamRegisterDevice() {
    const idPayload = this._decodeJwtPayload(this._auth.idToken);
    const payload = {
      appVersion: constants.CIAM_APP_VERSION,
      firebaseToken: '',
      mobileId: this._device.mobileId,
      osVersion: constants.CIAM_OS_VERSION,
      os: constants.OS,
      deviceModel: this._device.deviceModel,
      email: this._loginData.email || idPayload?.email || '',
      sfPersonAccountId: idPayload?.custom_attributes?.PersonAccountId || ''
    };

    try {
      await this._session.post(`${constants.API_URL}/auth/v2/login`, payload, {
        headers: {
          Accept: 'application/json, text/plain, */*',
          'Content-Type': 'application/json;charset=utf-8',
          'id-token': this._auth.idToken,
          'cognito-token': this._auth.cognitoToken
        }
      });
      this._debugLog('✅ CIAM device login registered');
    } catch (error) {
      console.warn(`CIAM device login registration warning: ${formatError(error)}`);
    }
  }

  /**
   * Refreshes authentication tokens using the CIAM session ID
   * @private
   * @param {string} sessionId - CIAM session ID from previous authentication
   * @returns {Promise<boolean>} True if CIAM refresh succeeded, false otherwise
   * @example
   * const ok = await this._ciamRefresh(sessionId);
   */
  async _ciamRefresh(sessionId) {
    const url = `${constants.CIAM_URL}/refresh`;
    this._debugLog('🔄 Refreshing tokens via CIAM:', url);

    try {
      const response = await this._session.post(
        url,
        { session_id: sessionId },
        {
          headers: {
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/json;charset=utf-8'
          }
        }
      );

      const tokens = response.data?.tokens || {};
      if (!tokens.id_token || !tokens.cognito_token) {
        console.error('CIAM token refresh failed: missing id_token or cognito_token');
        return false;
      }

      this._expires = new Date();
      if (tokens.access_token) {
        this._auth.accessToken = tokens.access_token;
      }
      this._auth.idToken = tokens.id_token;
      this._auth.cognitoToken = tokens.cognito_token;
      if (tokens.refresh_token) {
        this._auth.refreshToken = tokens.refresh_token;
      }
      this._auth.sessionId = sessionId;

      this._lastRefreshError = null;
      this._updateTokenExpirations();
      this._emitTokens();
      this._debugLog('✅ CIAM tokens refreshed successfully');
      return true;
    } catch (error) {
      this._lastRefreshError = error;
      const detail = error.response?.status ? `HTTP ${error.response.status}` : formatError(error);
      console.error(`CIAM token refresh failed: ${detail}`);
      return false;
    }
  }

  /**
   * Performs complete authentication flow using Headless CIAM PKCE
   * Executes: PKCE generation → CIAM authorize → CIAM token exchange → device login → emit tokens
   * @public
   * @returns {Promise<void>}
   * @throws {HonPasswordExpiredError} If the hOn account password has expired
   * @throws {HonAuthenticationError} If any step of authentication fails
   * @throws {HonNoAuthenticationNeeded} If already authenticated (silently succeeds)
   * @example
   * const auth = new HonAuth(null, 'user@email.com', 'password123');
   * try {
   *   await auth.authenticate();
   *   console.log('Authentication successful!');
   *   console.log('Cognito Token:', auth.cognitoToken);
   * } catch (error) {
   *   console.error('Authentication failed:', error.message);
   * }
   */
  async authenticate() {
    this.clear();
    
    try {
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const sessionId = await this._ciamAuthorize(codeChallenge);
      await this._ciamGetToken(sessionId, codeVerifier);
      await this._ciamRegisterDevice();
      this._emitTokens();
    } catch (error) {
      if (error instanceof HonNoAuthenticationNeeded) {
        return;
      }
      throw error;
    }
  }

  /**
   * Refreshes authentication tokens using CIAM session ID or legacy refresh token
   * Use this to renew expired access/cognito tokens without full re-authentication
   * @public
   * @param {string} [refreshToken=''] - Legacy OAuth2 refresh token to use (optional)
   * @param {string} [sessionId=''] - CIAM session ID to use (optional)
   * @returns {Promise<boolean>} True if refresh successful, false otherwise
   * @example
   * // Using stored sessionId / refresh token
   * const success = await auth.refresh();
   * 
   * // Using explicit tokens
   * const success = await auth.refresh('my-refresh-token', 'my-session-id');
   */
  async refresh(refreshToken = '', sessionId = '') {
    this._lastRefreshError = null;

    if (sessionId) {
      this._auth.sessionId = sessionId;
    }
    if (refreshToken) {
      this._auth.refreshToken = refreshToken;
    }

    if (this._auth.sessionId) {
      const ciamOk = await this._ciamRefresh(this._auth.sessionId);
      if (ciamOk) {
        return true;
      }
      if (isNetworkError(this._lastRefreshError)) {
        return false;
      }
    }

    if (!this._auth.refreshToken) {
      return false;
    }

    const params = new URLSearchParams({
      client_id: constants.CLIENT_ID,
      refresh_token: this._auth.refreshToken,
      grant_type: 'refresh_token'
    });

    try {
      const response = await this._request.post(
        `${constants.AUTH_API}/services/oauth2/token`,
        params.toString(),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          }
        }
      );

      if (response.status >= 400) {
        await this._errorLogger(response, false);
        return false;
      }

      const data = response.data;
      this._expires = new Date();
      this._auth.idToken = data.id_token;
      this._auth.accessToken = data.access_token;
      this._updateTokenExpirations();
      
      const result = await this._apiAuth();
      // Event is emitted by _apiAuth()
      return result;
    } catch (error) {
      this._lastRefreshError = error;
      console.error(`Token refresh failed: ${formatError(error)}`);
      return false;
    }
  }

  /**
   * Sets authentication tokens from a saved session
   * Allows skipping full authentication if tokens are still valid.
   * Preserves sessionId and refreshToken even when tokens are expired so refresh() can use them.
   * 
   * @public
   * @param {Object} tokens - Token object from saved session
   * @param {string} tokens.accessToken - OAuth access token
   * @param {string} tokens.idToken - OpenID Connect ID token
   * @param {string} tokens.refreshToken - Token for refreshing expired tokens
   * @param {string} tokens.cognitoToken - AWS Cognito token (required for API calls)
   * @param {string} [tokens.sessionId] - CIAM session ID for CIAM refresh
   * @param {string|Date} tokens.expiresAt - Token expiration timestamp
   * @param {number} [tokens.expiresIn] - Seconds until expiration (optional)
   * @returns {boolean} True if tokens are valid and set, false otherwise
   * @example
   * const savedTokens = JSON.parse(fs.readFileSync('.tokens.json'));
   * if (auth.setTokens(savedTokens)) {
   *   console.log('Tokens loaded successfully');
   *   const api = new HonAPI(auth);
   * } else {
   *   console.log('Tokens expired, refreshing...');
   *   await auth.refresh(savedTokens.refreshToken, savedTokens.sessionId);
   * }
   */
  setTokens(tokens) {
    // 1. Validate input
    if (!tokens || typeof tokens !== 'object') {
      console.warn('setTokens: Invalid tokens object');
      return false;
    }

    // Preserve refresh credentials even if tokens are expired so refresh() can recover
    if (tokens.sessionId) {
      this._auth.sessionId = tokens.sessionId;
    }
    if (tokens.refreshToken) {
      this._auth.refreshToken = tokens.refreshToken;
    }

    // 2. Check required fields
    const required = ['accessToken', 'idToken', 'refreshToken', 'cognitoToken', 'expiresAt'];
    const missing = required.filter(field => !tokens[field]);
    if (missing.length > 0) {
      console.warn(`setTokens: Missing required fields: ${missing.join(', ')}`);
      return false;
    }

    // 3. Check expiration (with 5-minute buffer)
    const expirationTime = new Date(tokens.expiresAt).getTime();
    const bufferTime = 5 * 60 * 1000; // 5 minutes in milliseconds
    const now = Date.now();
    
    if (now + bufferTime >= expirationTime) {
      const timeUntilExpiry = Math.floor((expirationTime - now) / 1000);
      console.warn(`setTokens: Tokens expired or will expire soon (${timeUntilExpiry}s remaining)`);
      return false;
    }

    // 4. Set tokens
    this._auth.accessToken = tokens.accessToken;
    this._auth.idToken = tokens.idToken;
    this._auth.refreshToken = tokens.refreshToken;
    this._auth.cognitoToken = tokens.cognitoToken;
    this._auth.sessionId = tokens.sessionId || '';
    this._expires = new Date(tokens.expiresAt);
    this._tokenExpiresAt = new Date(tokens.expiresAt);

    const cognitoPayload = this._decodeJwtPayload(tokens.cognitoToken);
    if (cognitoPayload && typeof cognitoPayload.exp === 'number') {
      this._cognitoExpiresAt = new Date(cognitoPayload.exp * 1000);
    } else {
      this._cognitoExpiresAt = null;
    }
    
    if (tokens.expiresIn) {
      this._auth.expiresIn = tokens.expiresIn;
    }

    const timeRemaining = Math.floor((expirationTime - now) / 1000 / 60);
    this._debugLog(`setTokens: Tokens loaded successfully (${timeRemaining} minutes until expiration)`);
    
    // Emit tokens event
    this._emitTokens();
    
    return true;
  }

  /**
   * Emits tokens event with current authentication state
   * @private
   * @fires HonAuth#tokens
   */
  _emitTokens() {
    /**
     * Tokens event - emitted when tokens are generated or updated
     * @event HonAuth#tokens
     * @type {Object}
     * @property {string} accessToken - OAuth access token
     * @property {string} idToken - OpenID Connect ID token
     * @property {string} refreshToken - Token for refreshing expired tokens
     * @property {string} cognitoToken - AWS Cognito token (required for API calls)
     * @property {string} sessionId - CIAM session ID
     * @property {string} expiresAt - Token expiration timestamp (ISO 8601)
     * @property {number} expiresIn - Seconds until expiration
     */
    const expiresAtDate = this._tokenExpiresAt || new Date(
      this._expires.getTime() + (constants.TOKEN_EXPIRES_AFTER_HOURS * 60 * 60 * 1000)
    );
    const tokens = {
      accessToken: this._auth.accessToken,
      idToken: this._auth.idToken,
      refreshToken: this._auth.refreshToken,
      cognitoToken: this._auth.cognitoToken,
      sessionId: this._auth.sessionId || '',
      expiresAt: expiresAtDate.toISOString(),
      expiresIn: this._auth.expiresIn || 86400
    };
    
    this.emit('tokens', tokens);
  }

  /**
   * Clears all authentication data and cookies
   * Use this to log out or reset the authentication state
   * @public
   * @example
   * auth.clear();
   * console.log('Authentication cleared');
   */
  clear() {
    // Clear session cookies for auth domain
    if (this._session._cookieJar) {
      const authDomain = constants.AUTH_API.split('/').filter(p => p).pop();
      // Remove all cookies for the auth domain
      this._session._cookieJar.removeAllCookies((err) => {
        if (err) {
          console.error('Error clearing cookies:', err);
        }
      });
    }
    
    // Clear called URLs tracking
    if (this._request.calledUrls) {
      this._request.calledUrls = [];
    }
    
    // Clear all tokens
    this._auth.cognitoToken = '';
    this._auth.idToken = '';
    this._auth.accessToken = '';
    this._auth.refreshToken = '';
    this._auth.sessionId = '';
    this._tokenExpiresAt = null;
    this._cognitoExpiresAt = null;
    this._lastRefreshError = null;
  }
}

// Legacy compatibility
class Authenticator extends HonAuth {
    constructor() {
        super();
        this.userData = {};
    }

    validateCredentials(username, password) {
        // Logic to validate user credentials
        // This is a placeholder for actual validation logic
        return this.userData[username] && this.userData[username].password === password;
    }

    generateToken(userId) {
        // Logic to generate a token
        // This is a placeholder for actual token generation logic
        return `token-${userId}`;
    }

    login(username, password) {
        if (this.validateCredentials(username, password)) {
            const token = this.generateToken(username);
            return { success: true, token };
        } else {
            return { success: false, message: 'Invalid credentials' };
        }
    }

    logout() {
        // Logic to logout user
        return { success: true, message: 'User logged out successfully' };
    }
}

module.exports = { HonAuth, HonLoginData, HonAuthData, Authenticator };