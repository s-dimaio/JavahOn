/**
 * Main API client for hOn
 * Ported from pyhOn api.py
 */

const axios = require('axios');
const constants = require('../config/constants');
const {
  NoAuthenticationException,
  HonAuthenticationError,
  formatError
} = require('../utils/exceptions');
const { HonAuth } = require('../auth/authenticator');
const HonDevice = require('../auth/device');
const HonConnectionHandler = require('./handlers/hon');
const HonAnonymousConnectionHandler = require('./handlers/anonym');

/**
 * Main API client class
 */
class HonAPI {
  constructor(authOrOptions = {}) {
    // Check if first argument is a HonAuth instance
    if (authOrOptions && authOrOptions.constructor && authOrOptions.constructor.name === 'HonAuth') {
      // Direct auth instance provided
      this._email = '';
      this._password = '';
      this._anonymous = false;
      this._mobileId = '';
      this._refreshToken = '';
      this._session = authOrOptions._session;
      this._honHandler = new HonConnectionHandler(authOrOptions, authOrOptions._session);
      this._honAnonymousHandler = null;
    } else {
      // Options object provided
      const {
        email = '',
        password = '',
        anonymous = false,
        mobileId = '',
        refreshToken = '',
        session = null
      } = authOrOptions;

      this._email = email;
      this._password = password;
      this._anonymous = anonymous;
      this._mobileId = mobileId;
      this._refreshToken = refreshToken;
      this._honHandler = null;
      this._honAnonymousHandler = null;
      this._session = session || axios.create({
        timeout: 30000,
        withCredentials: true
      });
    }
  }

  /**
   * Get authentication instance
   * @returns {HonAuth} Authentication instance
   */
  get auth() {
    if (!this._honHandler || !this._honHandler._auth) {
      throw new NoAuthenticationException();
    }
    return this._honHandler._auth;
  }

  /**
   * Get authenticated connection handler
   * @returns {HonConnectionHandler} Authenticated handler
   * @private
   */
  get _hon() {
    if (!this._honHandler) {
      throw new NoAuthenticationException();
    }
    return this._honHandler;
  }

  /**
   * Get anonymous connection handler
   * @returns {HonAnonymousConnectionHandler} Anonymous handler
   * @private
   */
  get _honAnonymous() {
    if (!this._honAnonymousHandler) {
      throw new NoAuthenticationException();
    }
    return this._honAnonymousHandler;
  }

  /**
   * Log debug messages (only if debug mode is enabled in auth)
   * @private
   * @param {...any} args - Arguments to log
   */
  _debugLog(...args) {
    try {
      if (this._honHandler && this._honHandler._auth && this._honHandler._auth._debug) {
        console.log(...args);
      }
    } catch (error) {
      // Silently ignore if auth not available
    }
  }

  /**
   * Initialize the API client
   * @returns {Promise<HonAPI>} Initialized client
   */
  async create() {
    // Always create anonymous handler
    this._honAnonymousHandler = await HonAnonymousConnectionHandler.create(this._session);

    // Create authenticated handler if not anonymous
    if (!this._anonymous) {
      const device = new HonDevice(this._mobileId);
      const auth = new HonAuth(this._session, this._email, this._password, device);

      // If refresh token is provided, try to use it
      if (this._refreshToken) {
        auth._auth.refreshToken = this._refreshToken;
        try {
          const refreshed = await auth.refresh();
          if (!refreshed) {
            // If refresh fails, fall back to full authentication
            await auth.authenticate();
          }
        } catch (error) {
          // If refresh fails, fall back to full authentication
          await auth.authenticate();
        }
      } else {
        // Perform full authentication
        await auth.authenticate();
      }

      this._honHandler = new HonConnectionHandler(auth, this._session);
    }

    return this;
  }

  /**
   * Load appliances from the API.
   * Emits detailed debug logs about the raw API response to help diagnose
   * cases where the server returns 0 appliances or an unexpected structure.
   * @public
   * @returns {Promise<Array>} List of appliances
   * @throws {HonAuthenticationError} If the HTTP request fails
   * @example
   * const appliances = await api.loadAppliances();
   * console.log(`Found ${appliances.length} appliances`);
   */
  async loadAppliances() {
    try {
      const deviceId = this._auth && this._auth.device ? this._auth.device.mobileId : 'JavahOn';
      const response = await this._hon.post(
        `${constants.API_URL}/unified-api/v1/view/appliance-list`,
        { deviceId }
      );
      const result = response.data;

      this._debugLog(`📡 loadAppliances() - HTTP status: ${response.status}`);

      if (result && result.success && result.modules && result.modules.applianceList && result.modules.applianceList.success) {
        const payload = result.modules.applianceList.payload;
        if (payload && payload.appliances) {
          const list = payload.appliances;
          this._debugLog(`📡 loadAppliances() - Found ${list.length} appliance(s)`);
          list.forEach((a, i) => {
            this._debugLog(`📡   [${i}] type=${a.applianceTypeName || a.applianceType || '?'} | mac=${a.macAddress || a.serialNumber || '?'} | name=${a.nickName || a.modelName || '?'} | brand=${a.brand || '?'}`);
          });
          return list;
        }
      } else {
        this._debugLog(`⚠️  loadAppliances() - Unexpected response structure. Full response data: ${JSON.stringify(result).substring(0, 500)}`);
      }

      this._debugLog('⚠️  loadAppliances() - Returning empty array (no appliances found in response)');
      return [];
    } catch (error) {
      if (error.response) {
        this._debugLog(`❌ loadAppliances() - HTTP ${error.response.status} error`);
        this._debugLog(`❌ loadAppliances() - Response headers: ${JSON.stringify(error.response.headers)}`);
        this._debugLog(`❌ loadAppliances() - Response data: ${JSON.stringify(error.response.data).substring(0, 500)}`);
      }
      throw new HonAuthenticationError(`Failed to load appliances: ${formatError(error)}`);
    }
  }


  /**
   * Load commands for a specific appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Commands data
   */
  async loadCommands(appliance) {
    // Check for required fields
    if (!appliance.applianceType && !appliance.info.applianceTypeName) {
      this._debugLog('⚠️  Appliance type missing, skipping commands load');
      return {};
    }

    const params = {
      applianceType: appliance.applianceType || appliance.info.applianceTypeName,
      macAddress: appliance.macAddress || appliance.info.serialNumber,
      os: constants.OS,
      appVersion: constants.APP_VERSION,
      code: appliance.code || appliance.info.code
    };

    // Add applianceModelId only if present (not all devices have it)
    const modelId = appliance.applianceModelId || appliance.info.applianceModelId;
    if (modelId) {
      params.applianceModelId = modelId;
    }

    // Add optional parameters
    if (appliance.info?.eepromId) {
      params.firmwareId = appliance.info.eepromId;
    }
    if (appliance.info?.fwVersion) {
      params.fwVersion = appliance.info.fwVersion;
    }
    if (appliance.info?.series) {
      params.series = appliance.info.series;
    }

    this._debugLog('🔍 Loading commands with params:', JSON.stringify(params, null, 2));

    try {
      const url = `${constants.API_URL}/commands/v1/retrieve`;
      const response = await this._hon.get(url, { params });
      const result = response.data?.payload || {};

      if (!result || result.resultCode !== '0') {
        this._debugLog('⚠️  Commands load returned non-zero result code or empty response');
        this._debugLog('   This might be a virtual/unsupported device');
        return {};
      }

      delete result.resultCode;
      this._debugLog(`✅ Commands loaded successfully (${Object.keys(result).length} items)`);
      return result;
    } catch (error) {
      this._debugLog('⚠️  Load commands error:', error.response?.data?.error || formatError(error));
      this._debugLog('   Returning empty commands (device might not support commands)');
      return {}; // Return empty instead of throwing - some devices don't have commands
    }
  }

  /**
   * Load command history for appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Array>} Command history
   */
  async loadCommandHistory(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/appliance/${appliance.macAddress}/history`;
      const response = await this._hon.get(url);
      const result = response.data;

      if (!result || !result.payload) {
        return [];
      }

      return result.payload.history || [];
    } catch (error) {
      console.error('Failed to load command history:', formatError(error));
      return [];
    }
  }

  /**
   * Load favourites for appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Array>} Favourites
   */
  async loadFavourites(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/appliance/${appliance.macAddress}/favourite`;
      const response = await this._hon.get(url);
      const result = response.data;

      if (!result || !result.payload) {
        return [];
      }

      return result.payload.favourites || [];
    } catch (error) {
      console.error('Failed to load favourites:', formatError(error));
      return [];
    }
  }

  /**
   * Load last activity for appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Last activity
   */
  async loadLastActivity(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/retrieve-last-activity`;
      const params = { macAddress: appliance.macAddress };
      const response = await this._hon.get(url, { params });
      const result = response.data;

      if (result && result.attributes) {
        return result.attributes;
      }

      return {};
    } catch (error) {
      this._debugLog('Failed to load last activity:', formatError(error));
      return {};
    }
  }

  /**
   * Load appliance model data
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Appliance model data
   */
  async loadApplianceData(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/appliance-model`;
      const params = {
        code: appliance.code,
        macAddress: appliance.macAddress
      };
      const response = await this._hon.get(url, { params });
      const result = response.data;

      if (result && result.payload && result.payload.applianceModel) {
        return result.payload.applianceModel;
      }

      return {};
    } catch (error) {
      console.error('Failed to load appliance data:', formatError(error));
      return {};
    }
  }

  /**
   * Load attributes for appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Attributes
   */
  async loadAttributes(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/context`;
      const params = {
        macAddress: appliance.macAddress,
        applianceType: appliance.applianceType,
        category: 'CYCLE'
      };
      const response = await this._hon.get(url, { params });
      return response.data?.payload || {};
    } catch (error) {
      console.error('Failed to load attributes:', formatError(error));
      return {};
    }
  }

  /**
   * Load statistics for appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Statistics
   */
  async loadStatistics(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/statistics`;
      const params = {
        macAddress: appliance.macAddress,
        applianceType: appliance.applianceType
      };
      const response = await this._hon.get(url, { params });
      return response.data?.payload || {};
    } catch (error) {
      console.error('Failed to load statistics:', formatError(error));
      return {};
    }
  }

  /**
   * Load maintenance data for appliance
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Maintenance data
   */
  async loadMaintenance(appliance) {
    try {
      const url = `${constants.API_URL}/commands/v1/maintenance-cycle`;
      const params = { macAddress: appliance.macAddress };
      const response = await this._hon.get(url, { params });
      return response.data?.payload || {};
    } catch (error) {
      this._debugLog('Failed to load maintenance:', formatError(error));
      return {};
    }
  }

  /**
   * Get translations for specified language from hOn API
   * Translations include programs, states, parameters, and error messages
   * 
   * This method works by:
   * 1. Calling app-config to get the translation file URL
   * 2. Downloading the translation JSON from that URL
   * 
   * @param {string} language - Language code (e.g., 'en', 'it', 'de', 'fr', 'es')
   * @returns {Promise<Object>} Translation dictionary with keys like:
   *   - PROGRAMS.WM.COTTONS: "Cottons" (program names)
   *   - WASHING_CMD&CTRL.PHASE_READY.TITLE: "Ready" (states)
   * @example
   * const translations = await api.getTranslations('it');
   * console.log(translations['PROGRAMS.WM.COTTONS']); // "Cotone"
   */
  async getTranslations(language = 'en') {
    try {
      // Step 1: Get app config to find translation URL
      const config = await this.getAppConfig(language);

      if (!config?.language?.jsonPath) {
        this._debugLog('⚠️  No translation URL found in app config');
        return {};
      }

      const translationUrl = config.language.jsonPath;
      this._debugLog(`📚 Translation URL: ${translationUrl}`);

      // Step 2: Download translations from the URL (anonymous request)
      const axios = require('axios');
      const response = await axios.get(translationUrl, { timeout: 30000 });

      if (response.data) {
        this._debugLog(`✅ Loaded translations for language: ${language}`);
        return response.data;
      }

      return {};
    } catch (error) {
      console.error('Failed to load translations:', formatError(error));
      return {};
    }
  }

  /**
   * Get app configuration including translation URLs
   * Uses anonymous endpoint (no authentication required)
   * @param {string} language - Language code
   * @param {boolean} beta - Include beta features
   * @returns {Promise<Object>} App configuration
   */
  async getAppConfig(language = 'en', beta = true) {
    try {
      const url = `${constants.API_URL}/app-config`;
      const payload = {
        languageCode: language,
        beta: beta,
        appVersion: constants.APP_VERSION,
        os: constants.OS
      };

      // Use anonymous request with API key header (required by hOn API)
      const axios = require('axios');
      const response = await axios.post(url, payload, {
        timeout: 30000,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': constants.API_KEY
        }
      });

      return response.data?.payload || {};
    } catch (error) {
      console.error('Failed to load app config:', formatError(error));
      return {};
    }
  }

  /**
   * Send command to appliance
   * Ported EXACTLY from pyhOn api.py send_command method
   * @param {Object} appliance - Appliance object
   * @param {string} commandName - Command name
   * @param {Object} parameters - Command parameters
   * @param {Object} ancillaryParameters - Ancillary parameters
   * @param {string} programName - Program name (for startProgram)
   * @returns {Promise<boolean>} Success status
   */
  async sendCommand(appliance, commandName, parameters = {}, ancillaryParameters = {}, programName = '') {
    try {
      const now = new Date().toISOString();
      const timestamp = now.slice(0, -1) + 'Z'; // Remove trailing 'Z' and add it back (match pyhOn format)

      // Build data object EXACTLY like pyhOn
      const data = {
        macAddress: appliance.macAddress,
        timestamp: timestamp,
        commandName: commandName,
        transactionId: `${appliance.macAddress}_${timestamp}`,
        applianceOptions: appliance.options || {},
        device: this.auth._device.get(true),
        attributes: {
          channel: 'mobileApp',
          origin: 'standardProgram',
          energyLabel: '0'
        },
        ancillaryParameters: ancillaryParameters,
        parameters: parameters,
        applianceType: appliance.applianceType
      };

      // Add prStr to attributes if present in parameters (like official hOn app)
      if (parameters.prStr) {
        data.attributes.prStr = parameters.prStr;
      }

      // Add programName for startProgram command
      if (commandName === 'startProgram' && programName) {
        data.programName = programName.toUpperCase();
      }

      const url = `${constants.API_URL}/commands/v1/send`;

      console.log('📤 [JavahOn] Sending command:', commandName);
      console.log('   URL:', url);
      console.log('   macAddress:', data.macAddress);
      console.log('   applianceType:', data.applianceType);

      // Log complete payload for debugging
      if (commandName === 'startProgram') {
        console.log('📋 [JavahOn] Complete API Payload:');
        console.log(JSON.stringify(data, null, 2));
      } else {
        console.log('   parameters:', JSON.stringify(parameters));
        console.log('   ancillaryParameters:', JSON.stringify(ancillaryParameters));
      }

      const response = await this._hon.post(url, data);

      const resultCode = response.data?.payload?.resultCode;
      if (resultCode === '0') {
        console.log('✅ [JavahOn] Command sent successfully');
        return true;
      }

      console.error('❌ [JavahOn] Command failed with resultCode:', resultCode);
      console.error('   Response:', JSON.stringify(response.data));
      console.error('   Request payload:', JSON.stringify(data, null, 2));
      return false;
    } catch (error) {
      console.error('❌ [JavahOn] Command error:', formatError(error));
      if (error.response) {
        console.error('   Status:', error.response.status);
        console.error('   Data:', JSON.stringify(error.response.data));
      }
      throw new HonAuthenticationError(`Failed to send command: ${formatError(error)}`);
    }
  }

  /**
   * Get appliance statistics
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Statistics data
   */
  async getStatistics(appliance) {
    const params = {
      macAddress: appliance.macAddress,
      applianceType: appliance.applianceType,
      applianceModelId: appliance.applianceModelId
    };

    try {
      const response = await this._hon.get(`${constants.API_URL}/commands/v1/statistics`, {
        params
      });

      return response.data;
    } catch (error) {
      throw new HonAuthenticationError(`Failed to get statistics: ${formatError(error)}`);
    }
  }

  /**
   * Get appliance maintenance info
   * @param {Object} appliance - Appliance object
   * @returns {Promise<Object>} Maintenance data
   */
  async getMaintenance(appliance) {
    const params = {
      macAddress: appliance.macAddress,
      applianceType: appliance.applianceType,
      applianceModelId: appliance.applianceModelId
    };

    try {
      const response = await this._hon.get(`${constants.API_URL}/commands/v1/maintenance`, {
        params
      });

      return response.data;
    } catch (error) {
      throw new HonAuthenticationError(`Failed to get maintenance info: ${formatError(error)}`);
    }
  }

  /**
   * Generate transaction ID for commands
   * @returns {string} Transaction ID
   * @private
   */
  _generateTransactionId() {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Load AWS IoT token for MQTT authentication
   * Required for WebSocket connection to AWS IoT Core
   * @returns {Promise<string>} AWS tokenSigned for custom authorizer
   */
  async loadAwsToken() {
    try {
      const url = `${constants.API_URL}/auth/v1/introspection`;
      const response = await this._honHandler.get(url);
      const introspection = response.data?.payload || {};
      return introspection.tokenSigned || '';
    } catch (error) {
      console.error('Failed to load AWS token:', formatError(error));
      throw error;
    }
  }

  /**
   * Close the API client and cleanup resources
   */
  async close() {
    // Implementation depends on how axios handles cleanup
    // For now, just clear authentication
    if (this._honHandler && this._honHandler._auth) {
      this._honHandler._auth.clear();
    }
  }
}

// Legacy compatibility
class ApiClient extends HonAPI {
  constructor(baseUrl) {
    super({ anonymous: true });
    this.baseUrl = baseUrl;
    this.headers = {
      'Content-Type': 'application/json',
    };
  }

  async login(credentials) {
    const response = await fetch(`${this.baseUrl}/login`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(credentials),
    });
    return this.handleResponse(response);
  }

  async logout(token) {
    const response = await fetch(`${this.baseUrl}/logout`, {
      method: 'POST',
      headers: {
        ...this.headers,
        'Authorization': `Bearer ${token}`,
      },
    });
    return this.handleResponse(response);
  }

  async handleResponse(response) {
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.message || 'An error occurred');
    }
    return response.json();
  }
}

module.exports = { HonAPI, ApiClient };