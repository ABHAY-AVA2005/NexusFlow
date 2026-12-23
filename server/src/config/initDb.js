const mongoose = require('mongoose');
const Rule = require('../models/rule.model');
const Alert = require('../models/alert.model');
const NotificationLog = require('../models/notificationLog.model');
const User = require('../models/user.model');
const DeviceKey = require('../models/deviceKey.model');

const TELEMETRY_COLLECTION = 'telemetry';

/**
 * Safely initializes required MongoDB collections and indexes on startup.
 *
 * - Creates the `telemetry` native Time-Series collection if it does not exist.
 * - Handles existing collections safely without dropping data.
 * - Ensures secondary indexes on `telemetry` and `rules` collections exist.
 *
 * @param {import('mongoose').Connection} [connection=mongoose.connection]
 * @returns {Promise<{ telemetryCollectionStatus: string, indexesEnsured: boolean }>}
 */
const initDb = async (connection = mongoose.connection) => {
  if (!connection || !connection.db) {
    throw new Error('Cannot initialize database before MongoDB connection is established.');
  }

  const db = connection.db;
  let telemetryCollectionStatus = 'existing_timeseries';

  const existing = await db.listCollections({ name: TELEMETRY_COLLECTION }).toArray();

  if (existing.length === 0) {
    await db.createCollection(TELEMETRY_COLLECTION, {
      timeseries: {
        timeField: 'timestamp',
        metaField: 'metadata',
        granularity: 'seconds'
      }
    });
    telemetryCollectionStatus = 'created_timeseries';
    console.log(`[InitDB] Created MongoDB Time-Series collection "${TELEMETRY_COLLECTION}".`);
  } else {
    const collectionInfo = existing[0];
    if (collectionInfo.type === 'timeseries') {
      console.log(`[InitDB] Time-Series collection "${TELEMETRY_COLLECTION}" already exists.`);
    } else {
      telemetryCollectionStatus = `existing_${collectionInfo.type || 'regular'}`;
      console.warn(
        `[InitDB] Warning: Collection "${TELEMETRY_COLLECTION}" already exists with type "${collectionInfo.type}" ` +
        'instead of "timeseries". Existing collection left untouched to preserve data.'
      );
    }
  }

  const telemetryCollection = db.collection(TELEMETRY_COLLECTION);
  await telemetryCollection.createIndex({ 'metadata.deviceId': 1, timestamp: -1 });
  await telemetryCollection.createIndex({ 'metadata.location': 1, timestamp: -1 });

  await Rule.init();
  await Alert.init();
  await NotificationLog.init();
  if (connection.readyState === 1) {
    await User.init();
    await DeviceKey.init();
  }

  console.log('[InitDB] Database collections and indexes verified.');
  return {
    telemetryCollectionStatus,
    indexesEnsured: true
  };
};

module.exports = initDb;
