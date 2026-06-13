/**
 * MongoDB connection helper. Singleton client shared across the process.
 */
'use strict';

const { MongoClient } = require('mongodb');
const config = require('../config');

let client = null;
let db = null;

async function getDb() {
  if (db) return db;
  client = new MongoClient(config.mongoUrl, {
    serverSelectionTimeoutMS: 5000,
  });
  await client.connect();
  db = client.db(config.mongoDb);
  return db;
}

/** Convenience accessors for the two collections. */
async function windows() {
  return (await getDb()).collection(config.collections.windows);
}
async function polymarketMarkets() {
  return (await getDb()).collection(config.collections.polymarketMarkets);
}

async function closeMongo() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = { getDb, windows, polymarketMarkets, closeMongo };
