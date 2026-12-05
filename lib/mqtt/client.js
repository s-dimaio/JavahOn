/**
 * MQTT Client for AWS IoT Core Communication
 * Ported from pyhOn mqtt.py
 * 
 * Handles real-time communication with Haier appliances through AWS IoT Core
 * using WebSocket with custom authorizer authentication.
 */

const mqtt = require('mqtt');
const crypto = require('crypto');
const constants = require('../config/constants');
const EventEmitter = require('events');
const { formatError } = require('../utils/exceptions');

/**
 * MQTT Client for real-time appliance communication
 * @class MQTTClient
 * @extends EventEmitter
 */
class MQTTClient extends EventEmitter {
    /**
     * Create a new MQTT client
     * @public
     * @param {HonAPI} api - API client instance
     * @param {Array<Appliance>} appliances - List of appliances to monitor
     * @param {string} [mobileId=constants.MOBILE_ID] - Mobile device ID
     * @param {Object} [options={}] - Optional connection and reconnection configuration
     * @param {number} [options.reconnectBaseDelayMs=5000] - Initial reconnect delay in ms
     * @param {number} [options.reconnectMaxDelayMs=300000] - Maximum reconnect delay in ms
     * @param {number} [options.connectTimeoutMs=30000] - Initial connect timeout in ms
     * @param {Object} [options.mqttModule] - Optional mqtt module implementation (for testing)
     * @example
     * const client = new MQTTClient(api, appliances);
     */
    constructor(api, appliances, mobileId = constants.MOBILE_ID, options = {}) {
        super();
        this._api = api;
        this._appliances = appliances;
        this._mobileId = mobileId;
        this._client = null;
        this._connected = false;
        this._watchdogInterval = null;
        this._reconnecting = false;
        this._shouldReconnect = false;
        this._reconnectTimer = null;
        this._reconnectAttempts = 0;
        this._reconnectBaseDelayMs = Number(options.reconnectBaseDelayMs) > 0
            ? Number(options.reconnectBaseDelayMs)
            : 5000;
        this._reconnectMaxDelayMs = Number(options.reconnectMaxDelayMs) > 0
            ? Number(options.reconnectMaxDelayMs)
            : 300000;
        this._connectTimeoutMs = Number(options.connectTimeoutMs) > 0
            ? Number(options.connectTimeoutMs)
            : 30000;
        this._mqttModule = options.mqttModule || mqtt;
    }

    /**
     * Log debug messages (only if debug mode is enabled in auth)
     * @private
     * @param {...any} args - Arguments to log
     */
    _debugLog(...args) {
        try {
            if (this._api && this._api._honHandler && this._api._honHandler._auth &&
                this._api._honHandler._auth._debug) {
                console.log(...args);
            }
        } catch (error) {
            // Silently ignore if auth not available
        }
    }

    /**
     * Create and connect the MQTT client
     * @public
     * @param {HonAPI} api - API client instance
     * @param {Array<Appliance>} appliances - List of appliances to monitor
     * @param {string} [mobileId] - Mobile device ID
     * @param {Object} [options={}] - Optional connection and reconnection configuration
     * @returns {Promise<MQTTClient>} This client instance
     * @example
     * const client = await MQTTClient.create(api, appliances);
     */
    static async create(api, appliances, mobileId, options = {}) {
        const client = new MQTTClient(api, appliances, mobileId, options);
        await client.connect();
        return client;
    }

    /**
     * Connect to AWS IoT Core via WebSocket
     * @public
     * @returns {Promise<void>}
     * @throws {Error} When token retrieval or WebSocket/MQTT connection fails
     * @example
     * await client.connect();
     */
    async connect() {
        try {
            // Get AWS authentication token
            const tokenSigned = await this._api.loadAwsToken();
            const idToken = this._api.auth.idToken;

            this._debugLog('🔐 MQTT Authentication:');
            this._debugLog(`   tokenSigned: ${tokenSigned ? tokenSigned.substring(0, 50) + '...' : 'MISSING'}`);
            this._debugLog(`   idToken: ${idToken ? idToken.substring(0, 50) + '...' : 'MISSING'}`);

            if (!tokenSigned || !idToken) {
                throw new Error('Missing authentication tokens');
            }

            // Generate random client ID
            const randomHex = crypto.randomBytes(8).toString('hex');
            const clientId = `${this._mobileId}_${randomHex}`;

            this._debugLog(`   clientId: ${clientId}`);
            this._debugLog(`   endpoint: ${constants.AWS_ENDPOINT}`);

            // Build WebSocket URL with custom authorizer parameters
            const wsUrl = this._buildWebSocketUrl(tokenSigned, idToken, clientId);

            this._debugLog(`🔗 Connecting to: ${wsUrl.substring(0, 100)}...`);

            // Connect to MQTT broker
            this._client = this._mqttModule.connect(wsUrl, {
                clientId,
                protocolVersion: 5, // MQTT 5.0
                clean: true,
                reconnectPeriod: 0, // Disable auto-reconnect, we handle it manually
                keepalive: 30,
                connectTimeout: this._connectTimeoutMs,
                transformWsUrl: (url) => url // Prevent mqtt.js from modifying our URL
            });

            // Setup event handlers
            this._setupEventHandlers();

            // Wait for connection
            await this._waitForConnection();

            this._shouldReconnect = true;
            this._reconnectAttempts = 0;

            // Subscribe to appliance topics
            this._subscribeAppliances();

            this._debugLog('MQTT client connected successfully');
        } catch (error) {
            console.error('Failed to connect MQTT client:', formatError(error));
            this._cleanupClient();
            throw error;
        }
    }

    /**
     * Build WebSocket URL with custom authorizer parameters
     * @param {string} tokenSigned - AWS tokenSigned from introspection
     * @param {string} idToken - Cognito ID token
     * @param {string} clientId - MQTT client ID
     * @returns {string} WebSocket URL
     * @private
     */
    _buildWebSocketUrl(tokenSigned, idToken, clientId) {
        // AWS IoT Core WebSocket endpoint with custom authorizer
        // The parameters need to be in the URL query string for custom authorizer
        const params = new URLSearchParams();
        params.set('x-amz-customauthorizer-name', constants.AWS_AUTHORIZER);
        params.set('x-amz-customauthorizer-signature', tokenSigned);
        params.set('token', idToken);

        // Build base WebSocket URL
        const baseUrl = `wss://${constants.AWS_ENDPOINT}/mqtt`;
        return `${baseUrl}?${params.toString()}`;
    }

    /**
     * Setup MQTT event handlers
     * @private
     */
    _setupEventHandlers() {
        // Connection successful
        this._client.on('connect', (connack) => {
            this._connected = true;
            this._reconnecting = false;
            this._reconnectAttempts = 0;
            this._stopReconnectTimer();
            this._debugLog('MQTT connected:', connack);
            this.emit('connected', connack);
        });

        // Message received
        this._client.on('message', (topic, message) => {
            this._handleMessage(topic, message);
        });

        // Connection error - guard against uncaught EventEmitter errors when no listener is attached yet
        this._client.on('error', (error) => {
            console.error(`MQTT error: ${formatError(error)}`);
            if (this.listenerCount('error') > 0) {
                this.emit('error', error);
            }
        });

        // Connection closed - schedule backoff reconnect if not intentionally disconnected
        this._client.on('close', () => {
            this._connected = false;
            this._debugLog('MQTT connection closed');
            this.emit('disconnected');
            if (this._shouldReconnect && !this._reconnecting) {
                this._scheduleReconnect();
            }
        });

        // Reconnecting
        this._client.on('reconnect', () => {
            this._debugLog('MQTT attempting to reconnect...');
            this.emit('reconnecting');
        });

        // Offline
        this._client.on('offline', () => {
            this._connected = false;
            this._debugLog('MQTT client is offline');
            this.emit('offline');
        });
    }

    /**
     * Wait for connection to be established
     * @private
     * @returns {Promise<void>}
     */
    _waitForConnection() {
        return new Promise((resolve, reject) => {
            const client = this._client;
            if (!client) {
                reject(new Error('MQTT client not initialized'));
                return;
            }

            let settled = false;
            const cleanup = () => {
                clearTimeout(timeout);
                client.off('connect', onConnect);
                client.off('error', onError);
            };

            const timeout = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error('MQTT connection timeout'));
            }, this._connectTimeoutMs);

            const onConnect = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };

            const onError = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };

            client.once('connect', onConnect);
            client.once('error', onError);
        });
    }

    /**
     * Force-closes and detaches listeners from the underlying MQTT socket client
     * without altering _shouldReconnect.
     * @private
     * @returns {void}
     * @example
     * this._cleanupClient();
     */
    _cleanupClient() {
        if (!this._client) {
            this._connected = false;
            return;
        }

        const client = this._client;
        this._client = null;
        this._connected = false;

        try {
            client.removeAllListeners();
            client.end(true);
        } catch (_err) {
            // Best-effort cleanup of broken sockets
        }
    }

    /**
     * Subscribe to all appliance topics
     * @private
     */
    _subscribeAppliances() {
        if (!this._client || !this._connected) {
            console.warn('Cannot subscribe: client not connected');
            return;
        }

        for (const appliance of this._appliances) {
            const topics = appliance.info?.topics?.subscribe || [];

            if (topics.length === 0) {
                console.warn(`No topics found for appliance ${appliance.macAddress}`);
                continue;
            }

            for (const topic of topics) {
                this._client.subscribe(topic, { qos: 1 }, (err) => {
                    if (err) {
                        console.error(`Failed to subscribe to ${topic}:`, err.message);
                    } else {
                        this._debugLog(`Subscribed to ${topic}`);
                    }
                });
            }
        }
    }

    /**
     * Handle incoming MQTT message
     * @param {string} topic - Message topic
     * @param {Buffer} message - Message payload
     * @private
     */
    _handleMessage(topic, message) {
        try {
            console.log(`📨 MQTT Message received on topic: ${topic}`);
            const payload = JSON.parse(message.toString());
            console.log(`📦 Payload:`, JSON.stringify(payload, null, 2));

            // Determine message type from topic
            if (topic.includes('/appliancestatus/update')) {
                console.log('🔄 Handling appliance status update...');
                this._handleApplianceStatusUpdate(topic, payload);
            } else if (topic.includes('/connected/')) {
                console.log('🔗 Handling connection event (connected)...');
                this._handleConnectionEvent(topic, payload, true);
            } else if (topic.includes('/disconnected/')) {
                console.log('🔗 Handling connection event (disconnected)...');
                this._handleConnectionEvent(topic, payload, false);
            } else if (topic.includes('/discovery/update')) {
                console.log('🔍 Handling discovery update...');
                this._handleDiscoveryUpdate(topic, payload);
            } else {
                this._debugLog('Unknown topic:', topic, payload);
            }

            // Emit raw message event
            this.emit('message', { topic, payload });
            console.log('✅ Message handled successfully');
        } catch (error) {
            console.error('❌ Failed to handle message:', error.message);
            console.error('   Stack:', error.stack);
            console.error('   Topic:', topic);
            console.error('   Message:', message.toString());
        }
    }

    /**
     * Handle appliance status update
     * @param {string} topic - Message topic
     * @param {Object} payload - Message payload
     * @private
     */
    _handleApplianceStatusUpdate(topic, payload) {
        console.log('🔍 Processing appliance status update...');

        // Extract MAC address from topic
        const macMatch = topic.match(/haier\/things\/([^/]+)\//);
        if (!macMatch) {
            console.warn('Could not extract MAC address from topic:', topic);
            return;
        }

        const macAddress = macMatch[1];
        console.log(`   MAC: ${macAddress}`);

        const appliance = this._appliances.find(a => a.macAddress === macAddress);

        if (!appliance) {
            console.warn('Unknown appliance:', macAddress);
            return;
        }

        console.log(`   Appliance found: ${appliance.nickName}`);

        // Convert array-based parameters to object format if needed
        if (payload.parameters) {
            if (Array.isArray(payload.parameters)) {
                console.log(`   Converting array-based parameters to object...`);
                // Convert array format to object: [{parName: "x", parNewVal: "y"}] => {x: y}
                const params = {};
                for (const param of payload.parameters) {
                    if (param.parName && param.parNewVal !== undefined) {
                        params[param.parName] = param.parNewVal;
                    }
                }
                payload.parameters = params;
                console.log(`   Converted parameters:`, JSON.stringify(params, null, 2));
            }

            console.log(`   Processing ${Object.keys(payload.parameters).length} parameters...`);

            // Let the appliance handle its own state updates
            // This will update attributes AND trigger events (programStarted, etc.)
            // Note: For specific appliance types (WashingMachine, etc.), the instance is in appliance.extra
            const target = appliance.extra || appliance;

            if (typeof target.updateFromMQTT === 'function') {
                console.log('   📤 Calling updateFromMQTT()...');
                target.updateFromMQTT(payload);
                console.log('   ✅ Appliance updated via updateFromMQTT');
            } else {
                console.warn('   ⚠️  updateFromMQTT not available, skipping update');
            }
        }

        console.log('   📤 Emitting applianceUpdate event...');
        // Still emit event for backward compatibility (e.g., connection status monitoring)
        this.emit('applianceUpdate', { appliance, payload });
        console.log('   ✅ Appliance status update complete');
    }


    /**
     * Handle connection event
     * @param {string} topic - Message topic
     * @param {Object} payload - Message payload
     * @param {boolean} connected - Connection status
     * @private
     */
    _handleConnectionEvent(topic, payload, connected) {
        const macMatch = topic.match(/\/([^/]+)$/);
        if (!macMatch) {
            return;
        }

        const macAddress = macMatch[1];
        const appliance = this._appliances.find(a => a.macAddress === macAddress);

        if (appliance) {
            appliance.connection = connected;
            this._debugLog(`[${macAddress}] ${connected ? 'Connected' : 'Disconnected'}`);

            this.emit('connectionChange', { appliance, connected, payload });
        }
    }

    /**
     * Handle discovery update
     * @param {string} topic - Message topic
     * @param {Object} payload - Message payload
     * @private
     */
    _handleDiscoveryUpdate(topic, payload) {
        this._debugLog('Discovery update:', topic, payload);
        this.emit('discovery', { topic, payload });
    }

    /**
     * Schedules an automatic reconnection attempt using exponential backoff with jitter.
     * Continues rescheduling across transient failures until disconnect() is called.
     * @private
     * @returns {void}
     * @example
     * this._scheduleReconnect();
     */
    _scheduleReconnect() {
        if (!this._shouldReconnect || this._reconnectTimer || this._reconnecting) {
            return;
        }

        const expDelay = Math.min(
            this._reconnectBaseDelayMs * Math.pow(2, this._reconnectAttempts),
            this._reconnectMaxDelayMs
        );
        const jitter = Math.floor(expDelay * 0.1 * (Math.random() * 2 - 1));
        const delay = Math.max(50, expDelay + jitter);
        this._reconnectAttempts += 1;

        this._debugLog(`Scheduling MQTT reconnect attempt #${this._reconnectAttempts} in ${delay}ms...`);

        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            this._reconnect();
        }, delay);
    }

    /**
     * Executes a single reconnection attempt and schedules the next retry if it fails.
     * @private
     * @returns {Promise<void>}
     * @example
     * await this._reconnect();
     */
    async _reconnect() {
        if (!this._shouldReconnect || this._connected || this._reconnecting) {
            return;
        }

        this._reconnecting = true;
        this.emit('reconnecting');

        try {
            this._cleanupClient();
            await this.connect();
        } catch (error) {
            console.error(`MQTT reconnection failed (attempt ${this._reconnectAttempts}): ${formatError(error)}`);
            this._reconnecting = false;
            if (this._shouldReconnect) {
                this._scheduleReconnect();
            }
        }
    }

    /**
     * Stops any pending reconnection timer or legacy watchdog interval.
     * @private
     * @returns {void}
     * @example
     * this._stopReconnectTimer();
     */
    _stopReconnectTimer() {
        if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
        if (this._watchdogInterval) {
            clearInterval(this._watchdogInterval);
            this._watchdogInterval = null;
        }
    }

    /**
     * Legacy alias to stop any active reconnect/watchdog timers.
     * @private
     * @returns {void}
     */
    _stopWatchdog() {
        this._stopReconnectTimer();
    }

    /**
     * Disconnect from MQTT broker permanently without scheduling reconnects.
     * Uses forced close with a safety timeout so dead sockets never hang shutdown.
     * @public
     * @returns {Promise<void>}
     * @example
     * await client.disconnect();
     */
    async disconnect() {
        this._shouldReconnect = false;
        this._reconnecting = false;
        this._stopReconnectTimer();

        if (this._client) {
            const client = this._client;
            this._client = null;
            this._connected = false;
            client.removeAllListeners();

            return new Promise((resolve) => {
                let resolved = false;
                const done = () => {
                    if (resolved) return;
                    resolved = true;
                    clearTimeout(safetyTimer);
                    this._debugLog('MQTT client disconnected');
                    resolve();
                };

                const safetyTimer = setTimeout(done, 500);
                try {
                    client.end(true, {}, done);
                } catch (_err) {
                    done();
                }
            });
        }
    }

    /**
     * Check if client is connected
     * @returns {boolean} Connection status
     */
    isConnected() {
        return this._connected;
    }

    /**
     * Get list of monitored appliances
     * @returns {Array<Appliance>} Appliances
     */
    getAppliances() {
        return this._appliances;
    }
}

module.exports = MQTTClient;
