/**
 * RxJS Configurable Telemetry Buffering & Batch Processing Service
 *
 * Buffers incoming telemetry records in an RxJS Subject pipeline and flushes
 * them in configurable batch sizes or time intervals using efficient MongoDB
 * batch insertion (Telemetry.insertMany).
 *
 * @module services/telemetryBatcher.service
 */

const { Subject, from } = require('rxjs');
const { buffer, filter, tap, concatMap } = require('rxjs/operators');
const config = require('../config/env');
const Telemetry = require('../models/telemetry.model');
const { publishTelemetry } = require('./telemetryStream.service');

const defaultPersistFn = async (records, options = {}) => {
  return Telemetry.insertMany(records, {
    ordered: options.ordered === true
  });
};

/**
 * Factory creating a configurable RxJS telemetry batch processor.
 *
 * @param {object} [initialOptions={}]
 * @param {number} [initialOptions.batchSize] - Max records per batch before immediate flush.
 * @param {number} [initialOptions.flushIntervalMs] - Max wait (ms) from first item before flush.
 * @param {boolean} [initialOptions.ordered=false] - Whether MongoDB insertMany is ordered.
 * @param {boolean} [initialOptions.publishToStream=true] - Publish persisted docs to RxJS central stream.
 * @param {Function} [initialOptions.persistFn] - Custom persistence function (for testing/overrides).
 * @param {Function} [initialOptions.onBatchFlushed] - Optional callback after each batch flush.
 * @param {Function} [initialOptions.onBatchError] - Optional callback when batch persistence fails.
 */
const createTelemetryBatcher = (initialOptions = {}) => {
  let settings = {
    batchSize: config.telemetryBatchSize,
    flushIntervalMs: config.telemetryBatchIntervalMs,
    ordered: false,
    publishToStream: true,
    persistFn: defaultPersistFn,
    onBatchFlushed: null,
    onBatchError: null,
    ...initialOptions
  };

  let input$ = new Subject();
  let windowClose$ = new Subject();
  let pendingCount = 0;
  let activeOrQueuedBatches = 0;
  let idleWaiters = [];
  let flushTimer = null;
  let isShutdown = false;

  const stats = {
    enqueuedCount: 0,
    persistedCount: 0,
    failedCount: 0,
    batchesFlushed: 0,
    lastBatchSize: 0,
    lastFlushDurationMs: 0
  };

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

  const triggerWindowClose = () => {
    clearFlushTimer();
    if (pendingCount > 0) {
      pendingCount = 0;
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

  const processBatch = async (batch) => {
    const startNs = process.hrtime.bigint();
    let insertedDocs = [];
    let batchFailed = 0;

    try {
      const result = await settings.persistFn(batch, { ordered: settings.ordered });
      insertedDocs = Array.isArray(result) ? result : [];
    } catch (err) {
      // Handle partial bulk write successes if MongoDB driver returned insertedDocs
      if (Array.isArray(err.insertedDocs)) {
        insertedDocs = err.insertedDocs;
      }
      batchFailed = Math.max(0, batch.length - insertedDocs.length);
      stats.failedCount += batchFailed;

      if (typeof settings.onBatchError === 'function') {
        try {
          settings.onBatchError(err, batch);
        } catch (_) {}
      } else {
        console.error(`[TelemetryBatcher] Batch persistence error (${batch.length} records):`, err.message);
      }
    }

    if (insertedDocs.length > 0) {
      stats.persistedCount += insertedDocs.length;

      if (settings.publishToStream) {
        for (const doc of insertedDocs) {
          try {
            const plain = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc;
            publishTelemetry(plain);
          } catch (streamErr) {
            console.error('[TelemetryBatcher] Failed to publish batch item to stream:', streamErr.message);
          }
        }
      }
    }

    const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    stats.batchesFlushed += 1;
    stats.lastBatchSize = batch.length;
    stats.lastFlushDurationMs = Number(durationMs.toFixed(2));

    if (typeof settings.onBatchFlushed === 'function') {
      try {
        settings.onBatchFlushed({
          batchSize: batch.length,
          persisted: insertedDocs.length,
          failed: batchFailed,
          durationMs: stats.lastFlushDurationMs
        });
      } catch (_) {}
    }

    activeOrQueuedBatches = Math.max(0, activeOrQueuedBatches - 1);
    notifyIdleWaitersIfDone();
  };

  const subscribePipeline = () => {
    return input$
      .pipe(
        buffer(windowClose$),
        filter((batch) => batch.length > 0),
        tap(() => {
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

    if (newOptions.ordered !== undefined) {
      settings.ordered = Boolean(newOptions.ordered);
    }

    if (newOptions.publishToStream !== undefined) {
      settings.publishToStream = Boolean(newOptions.publishToStream);
    }

    if (typeof newOptions.persistFn === 'function') {
      settings.persistFn = newOptions.persistFn;
    }

    if (newOptions.onBatchFlushed !== undefined) {
      settings.onBatchFlushed = newOptions.onBatchFlushed;
    }

    if (newOptions.onBatchError !== undefined) {
      settings.onBatchError = newOptions.onBatchError;
    }

    return getConfig();
  };

  const enqueue = (record) => {
    if (isShutdown) {
      throw new Error('TelemetryBatcher is shut down and cannot accept new records.');
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('TelemetryBatcher.enqueue requires a sanitized telemetry object.');
    }

    stats.enqueuedCount += 1;
    pendingCount += 1;
    input$.next(record);

    if (pendingCount >= settings.batchSize) {
      triggerWindowClose();
    } else {
      scheduleTimerIfNeeded();
    }
  };

  const enqueueMany = (records) => {
    if (!Array.isArray(records)) {
      throw new Error('TelemetryBatcher.enqueueMany requires an array of records.');
    }
    for (const record of records) {
      enqueue(record);
    }
    return records.length;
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
    await flush();
    clearFlushTimer();
    if (subscription && !subscription.closed) {
      subscription.unsubscribe();
    }
    return getStats();
  };

  const restart = () => {
    if (!isShutdown) return;
    clearFlushTimer();
    pendingCount = 0;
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
    ordered: settings.ordered,
    publishToStream: settings.publishToStream
  });

  const getStats = () => ({
    ...stats,
    pendingCount,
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
  telemetryBatcher
};
