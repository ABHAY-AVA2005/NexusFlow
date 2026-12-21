/**
 * RxJS Configurable Telemetry Buffering & Batch Processing Service
 *
 * Buffers incoming telemetry records in an RxJS Subject pipeline and flushes
 * them in configurable batch sizes or time intervals using efficient MongoDB
 * batch insertion (Telemetry.insertMany).
 *
 * Provides:
 *  - Accurate pending, queued, and in-flight record accounting.
 *  - Bounded backpressure (`maxPending`) with atomic all-or-nothing `enqueueMany()`.
 *  - Stable `_id` preservation across retries.
 *  - Safe transient-error retry with exponential backoff and ambiguous-write
 *    reconciliation (prevents silent duplicates on MongoDB Time-Series collections).
 *  - Shutdown-aware cancellable backoff delays.
 *
 * @module services/telemetryBatcher.service
 */

const mongoose = require('mongoose');
const { Subject, from } = require('rxjs');
const { buffer, filter, tap, concatMap } = require('rxjs/operators');
const config = require('../config/env');
const Telemetry = require('../models/telemetry.model');
const { publishTelemetry } = require('./telemetryStream.service');

const NON_RETRYABLE_ERROR_NAMES = new Set([
  'ValidationError',
  'ValidatorError',
  'CastError',
  'StrictModeError',
  'DocumentNotFoundError',
  'TypeError',
  'RangeError',
  'SyntaxError'
]);

const NON_RETRYABLE_MONGO_CODES = new Set([
  2,     // BadValue
  9,     // FailedToParse
  13,    // Unauthorized
  14,    // TypeMismatch
  16,    // InvalidLength
  17,    // ProtocolError
  18,    // AuthenticationFailed
  22,    // InvalidBSON
  51,    // ManualInterventionRequired
  66,    // ImmutableField
  121,   // DocumentValidationFailure
  10334, // BSONObjectTooLarge
  11000  // DuplicateKey
]);

const DEFINITE_NOT_COMMITTED_MONGO_CODES = new Set([
  6,     // HostUnreachable
  7,     // HostNotFound
  91,    // ShutdownInProgress
  189,   // PrimarySteppedDown
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436  // NotPrimaryOrSecondary
]);

const DEFINITE_NOT_COMMITTED_NODE_CODES = new Set([
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND'
]);

const AMBIGUOUS_NODE_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED'
]);

const AMBIGUOUS_MONGO_CODES = new Set([
  89,  // NetworkTimeout
  262  // ExceededTimeLimit
]);

const defaultPersistFn = async (records, options = {}) => {
  return Telemetry.insertMany(records, {
    ordered: options.ordered === true
  });
};

const defaultFindExistingIdsFn = async (ids) => {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const docs = await Telemetry.find({ _id: { $in: ids } }, { _id: 1 }).lean();
  return docs.map((doc) => doc._id);
};

const createOverloadedError = ({ requestedCount, availableCapacity, maxPending }) => {
  const err = new Error(
    `Telemetry batch queue is at capacity (${requestedCount} requested, ${availableCapacity} available of ${maxPending}).`
  );
  err.code = 'BATCHER_OVERLOADED';
  err.statusCode = 503;
  err.retryAfterSeconds = 1;
  err.requestedCount = requestedCount;
  err.availableCapacity = availableCapacity;
  err.maxPending = maxPending;
  return err;
};

const hasErrorLabel = (err, label) => {
  if (!err) return false;
  if (typeof err.hasErrorLabel === 'function') {
    try {
      return Boolean(err.hasErrorLabel(label));
    } catch (_) {
      return false;
    }
  }
  if (err.errorLabelSet && typeof err.errorLabelSet.has === 'function') {
    return err.errorLabelSet.has(label);
  }
  if (Array.isArray(err.errorLabels)) {
    return err.errorLabels.includes(label);
  }
  return false;
};

const extractNumericCode = (err) => {
  const raw = err?.code;
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
};

const extractStringCode = (err) => {
  const raw = err?.code || err?.cause?.code;
  return typeof raw === 'string' ? raw.toUpperCase() : '';
};

const isPermanentWriteError = (err) => {
  if (!err) return false;
  if (err.retryable === false) return true;
  if (NON_RETRYABLE_ERROR_NAMES.has(err.name)) return true;
  const numCode = extractNumericCode(err);
  if (numCode !== null && NON_RETRYABLE_MONGO_CODES.has(numCode)) return true;
  return false;
};

/**
 * Classifies a persistence failure into one of:
 *  - 'permanent'     : validation/auth/bad-data error; never retry.
 *  - 'retry_direct'  : transient failure confirmed not to have committed; safe to retry.
 *  - 'ambiguous'     : outcome unknown (e.g. network drop/timeout); must reconcile by _id before retrying.
 */
const classifyBatchError = (err) => {
  if (!err) return 'permanent';
  if (isPermanentWriteError(err)) return 'permanent';

  const name = String(err.name || '');
  const numCode = extractNumericCode(err);
  const strCode = extractStringCode(err);
  const msg = String(err.message || '');

  // Pre-commit / server-selection transient errors (definitely not written)
  if (name === 'MongoServerSelectionError') return 'retry_direct';
  if (DEFINITE_NOT_COMMITTED_NODE_CODES.has(strCode)) return 'retry_direct';
  if (numCode !== null && DEFINITE_NOT_COMMITTED_MONGO_CODES.has(numCode)) return 'retry_direct';
  if (err.notCommitted === true && err.transient === true) return 'retry_direct';

  // Network drops / timeouts / writeConcern errors have ambiguous commit outcome
  if (
    name === 'MongoNetworkError' ||
    name === 'MongoNetworkTimeoutError' ||
    AMBIGUOUS_NODE_CODES.has(strCode) ||
    (numCode !== null && AMBIGUOUS_MONGO_CODES.has(numCode)) ||
    Boolean(err.writeConcernError) ||
    /socket hang up|timed out|ECONNRESET|ETIMEDOUT|EPIPE/i.test(msg) ||
    hasErrorLabel(err, 'RetryableWriteError') ||
    hasErrorLabel(err, 'TransientTransactionError')
  ) {
    return 'ambiguous';
  }

  // Handle MongoBulkWriteError / partial write errors by inspecting per-doc writeErrors
  const writeErrors = Array.isArray(err.writeErrors) ? err.writeErrors : null;
  if (writeErrors && writeErrors.length > 0 && !err.writeConcernError) {
    const anyPermanent = writeErrors.some((we) => isPermanentWriteError(we));
    if (anyPermanent && writeErrors.every((we) => isPermanentWriteError(we))) {
      return 'permanent';
    }
    const allPreCommit = writeErrors.every((we) => {
      const code = extractNumericCode(we);
      return code !== null && DEFINITE_NOT_COMMITTED_MONGO_CODES.has(code);
    });
    return allPreCommit ? 'retry_direct' : 'ambiguous';
  }

  // Unknown errors default to ambiguous so callers never blindly duplicate writes
  return 'ambiguous';
};

const prepareRecordWithIdentity = (record) => {
  if (record._id !== undefined && record._id !== null && record._id !== '') {
    return { ...record };
  }
  return {
    ...record,
    _id: new mongoose.Types.ObjectId()
  };
};

const extractRecordIdKey = (record) => {
  if (!record || record._id === undefined || record._id === null) return null;
  return String(record._id);
};

/**
 * Factory creating a configurable RxJS telemetry batch processor.
 *
 * @param {object} [initialOptions={}]
 * @param {number} [initialOptions.batchSize] - Max records per batch before immediate flush.
 * @param {number} [initialOptions.flushIntervalMs] - Max wait (ms) from first item before flush.
 * @param {number} [initialOptions.maxPending] - Max total pending + queued + in-flight records.
 * @param {number} [initialOptions.maxRetries] - Max retry attempts for transient/reconciled failures.
 * @param {number} [initialOptions.retryBackoffMs] - Base exponential retry backoff delay (ms).
 * @param {boolean} [initialOptions.ordered=false] - Whether MongoDB insertMany is ordered.
 * @param {boolean} [initialOptions.publishToStream=true] - Publish persisted docs to RxJS central stream.
 * @param {Function} [initialOptions.persistFn] - Custom persistence function (for testing/overrides).
 * @param {Function} [initialOptions.findExistingIdsFn] - Lookup existing `_id`s to reconcile ambiguous writes.
 * @param {Function} [initialOptions.onBatchFlushed] - Optional callback after each batch flush.
 * @param {Function} [initialOptions.onBatchError] - Optional callback when batch persistence fails.
 */
const createTelemetryBatcher = (initialOptions = {}) => {
  let settings = {
    batchSize: config.telemetryBatchSize,
    flushIntervalMs: config.telemetryBatchIntervalMs,
    maxPending: config.telemetryBatchMaxPending,
    maxRetries: config.telemetryBatchMaxRetries,
    retryBackoffMs: config.telemetryBatchRetryBackoffMs,
    ordered: false,
    publishToStream: true,
    persistFn: defaultPersistFn,
    findExistingIdsFn: initialOptions.persistFn && initialOptions.persistFn !== defaultPersistFn
      ? null
      : defaultFindExistingIdsFn,
    onBatchFlushed: null,
    onBatchError: null,
    ...initialOptions
  };

  let input$ = new Subject();
  let windowClose$ = new Subject();
  let pendingCount = 0;
  let queuedCount = 0;
  let activeOrQueuedBatches = 0;
  let idleWaiters = [];
  let flushTimer = null;
  let isShutdown = false;
  const pendingSleepCancels = new Set();

  const stats = {
    enqueuedCount: 0,
    persistedCount: 0,
    failedCount: 0,
    rejectedCount: 0,
    retriedCount: 0,
    reconciledCount: 0,
    ambiguousErrorCount: 0,
    batchesFlushed: 0,
    lastBatchSize: 0,
    lastFlushDurationMs: 0
  };

  const getInFlightRecordCount = () => pendingCount + queuedCount;

  const notifyIdleWaitersIfDone = () => {
    if (activeOrQueuedBatches === 0 && idleWaiters.length > 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const clearFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const cancelPendingSleeps = () => {
    for (const cancel of Array.from(pendingSleepCancels)) {
      cancel();
    }
    pendingSleepCancels.clear();
  };

  const abortableSleep = (ms) => {
    if (isShutdown || ms <= 0) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (completed) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingSleepCancels.delete(onCancel);
        resolve(completed);
      };
      const onCancel = () => done(false);
      // Do NOT unref: active retry sleeps are awaited by flush() and explicitly cancelled by shutdown().
      const timer = setTimeout(() => done(true), ms);
      pendingSleepCancels.add(onCancel);
    });
  };

  const triggerWindowClose = () => {
    clearFlushTimer();
    if (pendingCount > 0) {
      windowClose$.next();
    }
  };

  const scheduleTimerIfNeeded = () => {
    if (!flushTimer && !isShutdown) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        triggerWindowClose();
      }, settings.flushIntervalMs);
      if (typeof flushTimer.unref === 'function') {
        flushTimer.unref();
      }
    }
  };

  const publishDocsToStream = (docs) => {
    if (!settings.publishToStream || docs.length === 0) return;
    for (const doc of docs) {
      try {
        const plain = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc;
        publishTelemetry(plain);
      } catch (streamErr) {
        console.error('[TelemetryBatcher] Failed to publish batch item to stream:', streamErr.message);
      }
    }
  };

  const reportBatchError = (err, remaining) => {
    if (typeof settings.onBatchError === 'function') {
      try {
        settings.onBatchError(err, remaining);
      } catch (_) {}
    } else {
      console.error(`[TelemetryBatcher] Batch persistence error (${remaining.length} records):`, err.message);
    }
  };

  const processBatch = async (batch) => {
    const startNs = process.hrtime.bigint();
    const persistedDocs = [];
    const persistedIdKeys = new Set();
    let remaining = batch.slice();
    let lastError = null;
    let attempt = 0;

    const markPersisted = (docs) => {
      for (const doc of docs) {
        const key = extractRecordIdKey(doc);
        if (key !== null) {
          if (persistedIdKeys.has(key)) continue;
          persistedIdKeys.add(key);
        }
        persistedDocs.push(doc);
      }
    };

    try {
      while (remaining.length > 0) {
        const attemptBatch = remaining.slice();

        try {
          const result = await settings.persistFn(attemptBatch, { ordered: settings.ordered });
          const inserted = Array.isArray(result) ? result : [];
          markPersisted(inserted);
          remaining = [];
          lastError = null;
          break;
        } catch (err) {
          lastError = err;

          // Collect any definitely inserted docs reported by MongoDB BulkWriteError
          if (Array.isArray(err.insertedDocs) && err.insertedDocs.length > 0) {
            markPersisted(err.insertedDocs);
            remaining = remaining.filter((rec) => {
              const key = extractRecordIdKey(rec);
              return key === null || !persistedIdKeys.has(key);
            });
          }

          if (remaining.length === 0) {
            lastError = null;
            break;
          }

          const classification = classifyBatchError(err);

          if (classification === 'permanent') {
            break;
          }

          // Drop permanently invalid records in mixed BulkWriteErrors using indices into attemptBatch
          if (Array.isArray(err.writeErrors) && err.writeErrors.length > 0 && !err.writeConcernError) {
            const permanentFailedIds = new Set();
            for (const we of err.writeErrors) {
              if (isPermanentWriteError(we) && Number.isInteger(we.index) && attemptBatch[we.index]) {
                const key = extractRecordIdKey(attemptBatch[we.index]);
                if (key !== null) permanentFailedIds.add(key);
              }
            }
            if (permanentFailedIds.size > 0) {
              const nonRetryableCount = remaining.filter((rec) => permanentFailedIds.has(extractRecordIdKey(rec))).length;
              stats.failedCount += nonRetryableCount;
              remaining = remaining.filter((rec) => !permanentFailedIds.has(extractRecordIdKey(rec)));
              if (remaining.length === 0) {
                break;
              }
            }
          }

          let shouldReconcileFirst = false;
          if (classification === 'ambiguous') {
            stats.ambiguousErrorCount += 1;
            if (typeof settings.findExistingIdsFn !== 'function') {
              // Unsafe to retry an ambiguous write without an _id reconciliation lookup
              break;
            }
            shouldReconcileFirst = true;
          }

          // Do not enter backoff delays or additional retries once shutdown begins
          if (isShutdown || attempt >= settings.maxRetries) {
            break;
          }

          let readyToRetryPersist = true;
          if (shouldReconcileFirst) {
            readyToRetryPersist = false;
            while (attempt < settings.maxRetries && !isShutdown) {
              const delayMs = settings.retryBackoffMs * (2 ** attempt);
              const slept = await abortableSleep(delayMs);
              if (!slept || isShutdown) {
                break;
              }

              const lookupIds = remaining
                .map((rec) => rec._id)
                .filter((id) => id !== undefined && id !== null);
              if (lookupIds.length === 0) {
                break;
              }

              attempt += 1;
              try {
                const existingIds = await settings.findExistingIdsFn(lookupIds);
                const existingKeySet = new Set(
                  (Array.isArray(existingIds) ? existingIds : []).map((id) => String(id))
                );
                if (existingKeySet.size > 0) {
                  const alreadyStored = remaining.filter((rec) => existingKeySet.has(extractRecordIdKey(rec)));
                  if (alreadyStored.length > 0) {
                    markPersisted(alreadyStored);
                    stats.reconciledCount += alreadyStored.length;
                    remaining = remaining.filter((rec) => !existingKeySet.has(extractRecordIdKey(rec)));
                  }
                }
                if (remaining.length === 0) {
                  lastError = null;
                } else {
                  readyToRetryPersist = true;
                }
                break;
              } catch (reconcileErr) {
                // Reconciliation failed — keep outcome ambiguous and NEVER call persistFn blindly
                lastError = reconcileErr;
              }
            }

            if (remaining.length === 0) {
              break;
            }
            if (!readyToRetryPersist || isShutdown) {
              break;
            }
            stats.retriedCount += 1;
            continue;
          }

          const delayMs = settings.retryBackoffMs * (2 ** attempt);
          const slept = await abortableSleep(delayMs);
          if (!slept || isShutdown) {
            break;
          }

          attempt += 1;
          stats.retriedCount += 1;
        }
      }

      if (remaining.length > 0) {
        stats.failedCount += remaining.length;
        if (lastError) {
          reportBatchError(lastError, remaining);
        }
      }

      if (persistedDocs.length > 0) {
        stats.persistedCount += persistedDocs.length;
        publishDocsToStream(persistedDocs);
      }

      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      stats.batchesFlushed += 1;
      stats.lastBatchSize = batch.length;
      stats.lastFlushDurationMs = Number(durationMs.toFixed(2));

      if (typeof settings.onBatchFlushed === 'function') {
        try {
          settings.onBatchFlushed({
            batchSize: batch.length,
            persisted: persistedDocs.length,
            failed: remaining.length,
            durationMs: stats.lastFlushDurationMs
          });
        } catch (_) {}
      }
    } finally {
      // Release queued/in-flight capacity only after persistence, retries, reconciliation, and publishing finish
      queuedCount = Math.max(0, queuedCount - batch.length);
      activeOrQueuedBatches = Math.max(0, activeOrQueuedBatches - 1);
      notifyIdleWaitersIfDone();
    }
  };

  const subscribePipeline = () => {
    return input$
      .pipe(
        buffer(windowClose$),
        filter((batch) => batch.length > 0),
        tap((batch) => {
          // Move records atomically from pending -> queued (never double-counted or dropped)
          pendingCount = Math.max(0, pendingCount - batch.length);
          queuedCount += batch.length;
          activeOrQueuedBatches += 1;
        }),
        concatMap((batch) => from(processBatch(batch)))
      )
      .subscribe({
        error: (err) => {
          console.error('[TelemetryBatcher] Unexpected pipeline error:', err.message);
        }
      });
  };

  let subscription = subscribePipeline();

  const configure = (newOptions = {}) => {
    if (newOptions.batchSize !== undefined) {
      const size = Number(newOptions.batchSize);
      if (!Number.isInteger(size) || size <= 0) {
        throw new Error('batchSize must be a positive integer.');
      }
      settings.batchSize = size;
    }

    if (newOptions.flushIntervalMs !== undefined) {
      const interval = Number(newOptions.flushIntervalMs);
      if (!Number.isInteger(interval) || interval <= 0) {
        throw new Error('flushIntervalMs must be a positive integer.');
      }
      settings.flushIntervalMs = interval;
    }

    if (newOptions.maxPending !== undefined) {
      const cap = Number(newOptions.maxPending);
      if (!Number.isInteger(cap) || cap <= 0) {
        throw new Error('maxPending must be a positive integer.');
      }
      settings.maxPending = cap;
    }

    if (newOptions.maxRetries !== undefined) {
      const retries = Number(newOptions.maxRetries);
      if (!Number.isInteger(retries) || retries < 0) {
        throw new Error('maxRetries must be a non-negative integer.');
      }
      settings.maxRetries = retries;
    }

    if (newOptions.retryBackoffMs !== undefined) {
      const backoff = Number(newOptions.retryBackoffMs);
      if (!Number.isInteger(backoff) || backoff <= 0) {
        throw new Error('retryBackoffMs must be a positive integer.');
      }
      settings.retryBackoffMs = backoff;
    }

    if (newOptions.ordered !== undefined) {
      settings.ordered = Boolean(newOptions.ordered);
    }

    if (newOptions.publishToStream !== undefined) {
      settings.publishToStream = Boolean(newOptions.publishToStream);
    }

    if (typeof newOptions.persistFn === 'function') {
      settings.persistFn = newOptions.persistFn;
      if (newOptions.findExistingIdsFn === undefined && newOptions.persistFn !== defaultPersistFn) {
        settings.findExistingIdsFn = null;
      } else if (newOptions.findExistingIdsFn === undefined && newOptions.persistFn === defaultPersistFn) {
        settings.findExistingIdsFn = defaultFindExistingIdsFn;
      }
    }

    if (newOptions.findExistingIdsFn !== undefined) {
      settings.findExistingIdsFn = typeof newOptions.findExistingIdsFn === 'function'
        ? newOptions.findExistingIdsFn
        : null;
    }

    if (newOptions.onBatchFlushed !== undefined) {
      settings.onBatchFlushed = newOptions.onBatchFlushed;
    }

    if (newOptions.onBatchError !== undefined) {
      settings.onBatchError = newOptions.onBatchError;
    }

    return getConfig();
  };

  const enqueuePrepared = (preparedRecord) => {
    stats.enqueuedCount += 1;
    pendingCount += 1;
    input$.next(preparedRecord);

    if (pendingCount >= settings.batchSize) {
      triggerWindowClose();
    } else {
      scheduleTimerIfNeeded();
    }
  };

  const enqueue = (record) => {
    if (isShutdown) {
      throw new Error('TelemetryBatcher is shut down and cannot accept new records.');
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('TelemetryBatcher.enqueue requires a sanitized telemetry object.');
    }

    const inFlight = getInFlightRecordCount();
    if (inFlight + 1 > settings.maxPending) {
      stats.rejectedCount += 1;
      throw createOverloadedError({
        requestedCount: 1,
        availableCapacity: Math.max(0, settings.maxPending - inFlight),
        maxPending: settings.maxPending
      });
    }

    enqueuePrepared(prepareRecordWithIdentity(record));
  };

  const enqueueMany = (records) => {
    if (isShutdown) {
      throw new Error('TelemetryBatcher is shut down and cannot accept new records.');
    }
    if (!Array.isArray(records)) {
      throw new Error('TelemetryBatcher.enqueueMany requires an array of records.');
    }

    // Validate all records before mutating any state so enqueueMany() is strictly atomic
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error(`TelemetryBatcher.enqueueMany requires sanitized objects (invalid item at index ${i}).`);
      }
    }

    const inFlight = getInFlightRecordCount();
    if (inFlight + records.length > settings.maxPending) {
      stats.rejectedCount += records.length;
      throw createOverloadedError({
        requestedCount: records.length,
        availableCapacity: Math.max(0, settings.maxPending - inFlight),
        maxPending: settings.maxPending
      });
    }

    const prepared = records.map(prepareRecordWithIdentity);
    for (const item of prepared) {
      enqueuePrepared(item);
    }
    return prepared.length;
  };

  const flush = async () => {
    triggerWindowClose();
    if (activeOrQueuedBatches > 0) {
      await new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    }
    return getStats();
  };

  const shutdown = async () => {
    if (isShutdown) return getStats();
    isShutdown = true;
    // Cancel any active backoff retry delays immediately so shutdown respects stop_grace_period
    cancelPendingSleeps();
    await flush();
    clearFlushTimer();
    cancelPendingSleeps();
    if (subscription && !subscription.closed) {
      subscription.unsubscribe();
    }
    return getStats();
  };

  const restart = () => {
    if (!isShutdown) return;
    clearFlushTimer();
    cancelPendingSleeps();
    pendingCount = 0;
    queuedCount = 0;
    activeOrQueuedBatches = 0;
    idleWaiters = [];
    input$ = new Subject();
    windowClose$ = new Subject();
    isShutdown = false;
    subscription = subscribePipeline();
  };

  const getConfig = () => ({
    batchSize: settings.batchSize,
    flushIntervalMs: settings.flushIntervalMs,
    maxPending: settings.maxPending,
    maxRetries: settings.maxRetries,
    retryBackoffMs: settings.retryBackoffMs,
    ordered: settings.ordered,
    publishToStream: settings.publishToStream
  });

  const getStats = () => ({
    ...stats,
    pendingCount,
    queuedCount,
    inFlightRecordCount: getInFlightRecordCount(),
    isShutdown
  });

  return {
    configure,
    enqueue,
    enqueueMany,
    flush,
    shutdown,
    restart,
    getConfig,
    getStats
  };
};

// Shared singleton instance used by HTTP / WebSocket ingestion and server shutdown
const telemetryBatcher = createTelemetryBatcher();

module.exports = {
  createTelemetryBatcher,
  classifyBatchError,
  telemetryBatcher
};
