'use strict';

/**
 * MQTT & Network Resilience Tests
 * Reproduces AggregateError [ETIMEDOUT] crashes, watchdog permanent stop,
 * CIAM refresh network fallback issues, and non-responsive socket disconnects.
 * @module test/test_mqtt_resilience
 */

const EventEmitter = require('events');
const { spawnSync } = require('child_process');

// Setup delegating mock hook on require.cache for 'mqtt' BEFORE loading JavahOn modules.
// mqtt@5 uses non-writable ESM-style getters on its exports object, so replacing
// require.cache[...].exports allows clean interception across both unpatched and patched code.
const mqttResolvedPath = require.resolve('mqtt');
const originalMqttExports = require('mqtt');
let activeMqttConnect = originalMqttExports.connect.bind(originalMqttExports);

const mqttProxyExports = {};
for (const key of Object.keys(originalMqttExports)) {
  if (key === 'connect') continue;
  Object.defineProperty(mqttProxyExports, key, {
    enumerable: true,
    configurable: true,
    get: () => originalMqttExports[key]
  });
}
mqttProxyExports.connect = function mockableConnect(...args) {
  return activeMqttConnect(...args);
};
require.cache[mqttResolvedPath].exports = mqttProxyExports;

const MQTTClient = require('../lib/mqtt/client');
const { HonAuth, formatError, isNetworkError } = require('../index');

/**
 * Creates a realistic Node.js 20+ AggregateError [ETIMEDOUT] with empty message,
 * matching internalConnectMultipleTimeout from node:net.
 * @private
 * @returns {AggregateError} Simulated network timeout AggregateError
 * @example
 * const err = _createAggregateTimeoutError();
 * // err.code === 'ETIMEDOUT', err.message === '', err.errors.length === 2
 */
function _createAggregateTimeoutError() {
  const e1 = new Error('connect ETIMEDOUT 52.16.0.1:443');
  e1.code = 'ETIMEDOUT';
  const e2 = new Error('connect ETIMEDOUT 2a05:d018::1:443');
  e2.code = 'ETIMEDOUT';
  const err = new AggregateError([e1, e2], '');
  err.code = 'ETIMEDOUT';
  return err;
}

/**
 * Creates a minimal fake MQTT.js client EventEmitter stub.
 * @private
 * @param {Function} [endHandler] - Optional custom handler for end(force, opts, cb)
 * @returns {EventEmitter} Fake mqtt client instance
 * @example
 * const fake = _createFakeMqttClient();
 */
function _createFakeMqttClient(endHandler = null) {
  const emitter = new EventEmitter();
  emitter.subscribe = (_topic, _opts, cb) => {
    if (typeof cb === 'function') cb(null);
  };
  emitter.end = (force, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (endHandler) {
      endHandler(force, opts, callback);
    } else if (typeof callback === 'function') {
      callback();
    }
  };
  return emitter;
}

/**
 * Creates a minimal mock HonAPI object for MQTTClient tests.
 * @private
 * @returns {Object} Mock API object with loadAwsToken() and auth.idToken
 * @example
 * const api = _createMockApi();
 */
function _createMockApi() {
  return {
    loadAwsToken: async () => 'signed-aws-token',
    auth: {
      idToken: 'mock-id-token'
    }
  };
}

/**
 * Helper to sleep asynchronously for a given duration.
 * @private
 * @param {number} ms - Milliseconds to wait
 * @returns {Promise<void>} Resolves after ms milliseconds
 * @example
 * await _sleep(50);
 */
function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Safely cleans up all timers on an MQTTClient instance so tests never hang.
 * @private
 * @param {MQTTClient|null} client - Client instance to clean up
 * @returns {void}
 * @example
 * _forceCleanupClientTimers(client);
 */
function _forceCleanupClientTimers(client) {
  if (!client) return;
  if (client._watchdogInterval) {
    clearInterval(client._watchdogInterval);
    client._watchdogInterval = null;
  }
  if (typeof client._stopReconnectTimer === 'function') {
    client._stopReconnectTimer();
  }
  if (client._reconnectTimer) {
    clearTimeout(client._reconnectTimer);
    client._reconnectTimer = null;
  }
  client._shouldReconnect = false;
}

// Isolated worker mode for Test 1: reproduces uncaught EventEmitter crash
if (process.argv.includes('--worker-create-etimedout')) {
  (async () => {
    activeMqttConnect = () => {
      const fakeClient = _createFakeMqttClient();
      setTimeout(() => {
        fakeClient.emit('error', _createAggregateTimeoutError());
      }, 50);
      return fakeClient;
    };

    try {
      await MQTTClient.create(_createMockApi(), []);
      console.error('UNEXPECTED_SUCCESS');
      process.exit(2);
    } catch (_err) {
      console.log('CAUGHT_CLEANLY');
      process.exit(0);
    }
  })();
} else {
  let passed = 0;
  let failed = 0;

  /**
   * Executes a single async test case and tracks pass/fail counts.
   * @private
   * @param {string} description - Test description
   * @param {Function} fn - Async test function
   * @returns {Promise<void>} Resolves when test finishes
   * @example
   * await _runTest('should work', async () => {});
   */
  async function _runTest(description, fn) {
    try {
      await fn();
      console.log(`✓ ${description}`);
      passed++;
    } catch (error) {
      console.log(`✗ ${description}`);
      console.log(`  Error: ${error.message}`);
      failed++;
    }
  }

  /**
   * Asserts that a condition is truthy.
   * @private
   * @param {boolean} condition - Condition to check
   * @param {string} message - Failure message
   * @returns {void}
   * @throws {Error} When condition is falsy
   * @example
   * _assert(value === 1, 'Expected value to be 1');
   */
  function _assert(condition, message) {
    if (!condition) {
      throw new Error(message || 'Assertion failed');
    }
  }

  (async () => {
    console.log('\n========================================');
    console.log('MQTT & NETWORK RESILIENCE TESTS');
    console.log('========================================\n');

    // Test 1: MQTTClient.create() with AggregateError [ETIMEDOUT] must not crash process
    await _runTest('MQTTClient.create() handles AggregateError [ETIMEDOUT] without uncaught crash', async () => {
      const res = spawnSync(
        process.execPath,
        [__filename, '--worker-create-etimedout'],
        { encoding: 'utf8', timeout: 10000 }
      );

      if (res.status !== 0 || !res.stdout.includes('CAUGHT_CLEANLY')) {
        const stderrExcerpt = (res.stderr || '').trim().split(/\r?\n/).slice(0, 12).join('\n  ');
        if (stderrExcerpt) {
          console.log(`  Worker stderr:\n  ${stderrExcerpt}`);
        }
        throw new Error(
          `Worker exited with status ${res.status} (expected 0 and CAUGHT_CLEANLY)`
        );
      }
    });

    // Test 2: Watchdog / reconnect survives failed reconnect attempt (AggregateError [ETIMEDOUT])
    await _runTest('MQTTClient survives failed reconnect (AggregateError [ETIMEDOUT]) and reconnects on next attempt', async () => {
      let connectCalls = 0;
      let firstSocket = null;
      let client = null;

      activeMqttConnect = () => {
        connectCalls++;
        const fakeSocket = _createFakeMqttClient();
        if (connectCalls === 1) {
          firstSocket = fakeSocket;
          setTimeout(() => fakeSocket.emit('connect', { reasonCode: 0 }), 20);
        } else if (connectCalls === 2) {
          setTimeout(() => fakeSocket.emit('error', _createAggregateTimeoutError()), 20);
        } else {
          setTimeout(() => fakeSocket.emit('connect', { reasonCode: 0 }), 20);
        }
        return fakeSocket;
      };

      try {
        client = new MQTTClient(_createMockApi(), [], 'TestMobile', {
          reconnectBaseDelayMs: 100,
          reconnectMaxDelayMs: 300
        });
        // Attach no-op error listener so Test 2 isolates the watchdog bug from Test 1
        client.on('error', () => {});

        await client.connect();
        _assert(client.isConnected(), 'Client should be connected after initial connect()');
        _assert(firstSocket !== null, 'Initial socket should be created');

        // Simulate unexpected connection drop
        firstSocket.emit('close');

        const deadline = Date.now() + 11500;
        while (Date.now() < deadline) {
          if (connectCalls >= 3 && client.isConnected()) {
            break;
          }
          await _sleep(100);
        }

        _assert(
          connectCalls >= 3 && client.isConnected(),
          `Expected >= 3 connect attempts and reconnected=true, got connectCalls=${connectCalls}, isConnected=${client.isConnected()}`
        );
      } finally {
        _forceCleanupClientTimers(client);
        if (client && typeof client.disconnect === 'function') {
          await Promise.race([client.disconnect().catch(() => {}), _sleep(300)]);
        }
        _forceCleanupClientTimers(client);
      }
    });

    // Test 3: HonAuth.refresh() (CIAM) handles AggregateError [ETIMEDOUT] without empty log or legacy fallback
    await _runTest('HonAuth.refresh() (CIAM) handles AggregateError [ETIMEDOUT] cleanly without legacy OAuth2 fallback', async () => {
      const auth = new HonAuth(null, 'test@example.com', 'password');
      auth._auth.sessionId = 'sess-123';
      auth._auth.refreshToken = 'legacy-rt-123';

      let legacyFallbackCalled = false;
      auth._session.post = async () => {
        throw _createAggregateTimeoutError();
      };
      auth._request.post = async () => {
        legacyFallbackCalled = true;
        const legacyErr = new Error('Request failed with status code 400');
        legacyErr.response = { status: 400 };
        throw legacyErr;
      };

      const capturedErrors = [];
      const originalConsoleError = console.error;
      console.error = (...args) => {
        capturedErrors.push(args.map((a) => String(a)).join(' '));
      };

      let ok;
      try {
        ok = await auth.refresh();
      } finally {
        console.error = originalConsoleError;
      }

      const combinedLogs = capturedErrors.join('\n');
      _assert(ok === false, `Expected refresh() to return false, got ${ok}`);
      _assert(
        combinedLogs.includes('ETIMEDOUT'),
        `Expected error log to mention ETIMEDOUT, got: ${JSON.stringify(combinedLogs)}`
      );
      _assert(
        legacyFallbackCalled === false,
        'Expected legacy /services/oauth2/token fallback NOT to be called when CIAM fails with network timeout'
      );
      _assert(
        auth.lastRefreshError && auth.lastRefreshError.code === 'ETIMEDOUT',
        `Expected auth.lastRefreshError.code === 'ETIMEDOUT', got ${auth.lastRefreshError}`
      );
    });

    // Test 4: MQTTClient.disconnect() does not hang when end(false) never invokes callback
    await _runTest('MQTTClient.disconnect() does not hang on dead socket where end(false) never calls back', async () => {
      let client = null;

      activeMqttConnect = () => {
        const fakeSocket = _createFakeMqttClient((force, _opts, cb) => {
          // Only invoke callback on forced close (force === true)
          if (force === true && typeof cb === 'function') {
            cb();
          }
        });
        setTimeout(() => fakeSocket.emit('connect', { reasonCode: 0 }), 20);
        return fakeSocket;
      };

      try {
        client = new MQTTClient(_createMockApi(), [], 'TestMobile', {
          reconnectBaseDelayMs: 100,
          reconnectMaxDelayMs: 300
        });
        client.on('error', () => {});
        await client.connect();

        const result = await Promise.race([
          client.disconnect().then(() => 'DISCONNECTED'),
          _sleep(1000).then(() => 'TIMEOUT')
        ]);

        _assert(result === 'DISCONNECTED', 'disconnect() timed out waiting on unforced end(false)');
      } finally {
        _forceCleanupClientTimers(client);
      }
    });

    // Test 5: formatError() and isNetworkError() handle AggregateError, AxiosError, HTTP errors, and nullish values
    await _runTest('formatError() and isNetworkError() classify and format network errors accurately', async () => {
      const aggErr = _createAggregateTimeoutError();
      const formattedAgg = formatError(aggErr);
      _assert(formattedAgg.includes('ETIMEDOUT'), `Expected ETIMEDOUT in formatted AggregateError, got: ${formattedAgg}`);
      _assert(formattedAgg.includes('52.16.0.1:443'), `Expected inner error IP in formatted AggregateError, got: ${formattedAgg}`);
      _assert(isNetworkError(aggErr) === true, 'AggregateError [ETIMEDOUT] should be classified as network error');

      const axiosStyleErr = new Error('');
      axiosStyleErr.code = 'ECONNRESET';
      _assert(formatError(axiosStyleErr) === 'ECONNRESET', `Expected ECONNRESET for empty-message error, got: ${formatError(axiosStyleErr)}`);
      _assert(isNetworkError(axiosStyleErr) === true, 'ECONNRESET without response should be classified as network error');

      const http401Err = new Error('Request failed with status code 401');
      http401Err.response = { status: 401 };
      _assert(isNetworkError(http401Err) === false, 'HTTP 401 response must NOT be classified as transient network error');

      const stdErr = new Error('Invalid credentials');
      _assert(formatError(stdErr) === 'Invalid credentials', 'Standard error message should be preserved');
      _assert(isNetworkError(stdErr) === false, 'Standard non-network error should return false');

      _assert(formatError(null) === 'Unknown error', 'Null should format as Unknown error');
      _assert(formatError(undefined) === 'Unknown error', 'Undefined should format as Unknown error');
      _assert(isNetworkError(null) === false, 'Null should not be classified as network error');
    });

    console.log('\n========================================');
    console.log('TEST SUMMARY');
    console.log('========================================');
    console.log(`Total: ${passed + failed}`);
    console.log(`✓ Passed: ${passed}`);
    console.log(`✗ Failed: ${failed}`);
    console.log('========================================\n');

    process.exit(failed > 0 ? 1 : 0);
  })();
}
