import mongoose from 'mongoose';
import { MemoryStore } from 'express-rate-limit';
import logger from '../utils/logger.js';

/**
 * Rate-limit counts kept in MongoDB, so every copy of the API shares them.
 *
 * On Vercel the API runs as many short-lived copies; counts kept in memory
 * are per copy and start from zero on every cold start, so a limit like
 * "10 failed sign-ins per 15 minutes" could be multiplied by the number of
 * copies. Here one document per key holds the hits and the window's end
 * (expired documents are removed by a TTL index).
 *
 * If the database cannot be reached, the count falls back to memory for that
 * request - the API never stops because of the limiter.
 */
const COLLECTION = 'ratelimits';
let indexReady = null;

const collection = () => mongoose.connection.db.collection(COLLECTION);

const ensureIndex = () => {
  if (!indexReady) {
    indexReady = collection()
      .createIndex({ resetAt: 1 }, { expireAfterSeconds: 60, name: 'ttl_resetAt' })
      .catch((err) => {
        indexReady = null;
        throw err;
      });
  }
  return indexReady;
};

export class MongoRateLimitStore {
  /** @param {string} prefix - keeps each limiter's counts apart (api:, auth:...) */
  constructor(prefix) {
    this.prefix = prefix;
    this.localKeys = false;
    this.fallback = new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.fallback.init(options);
  }

  get ready() {
    return mongoose.connection.readyState === 1 && mongoose.connection.db;
  }

  async increment(key) {
    if (!this.ready) return this.fallback.increment(key);
    try {
      await ensureIndex();
      const now = new Date();
      const expired = { $or: [{ $not: ['$resetAt'] }, { $lte: ['$resetAt', now] }] };
      // One atomic step: a new window starts at 1, an open one adds 1.
      const doc = await collection().findOneAndUpdate(
        { _id: `${this.prefix}${key}` },
        [
          {
            $set: {
              hits: { $cond: [expired, 1, { $add: ['$hits', 1] }] },
              resetAt: { $cond: [expired, new Date(now.getTime() + this.windowMs), '$resetAt'] },
            },
          },
        ],
        { upsert: true, returnDocument: 'after' }
      );
      const row = doc?.value !== undefined && doc?.ok !== undefined ? doc.value : doc;
      return { totalHits: Number(row?.hits || 1), resetTime: row?.resetAt ? new Date(row.resetAt) : new Date(now.getTime() + this.windowMs) };
    } catch (err) {
      logger.warn(`rate limit store unavailable, counting in memory: ${err.message}`);
      return this.fallback.increment(key);
    }
  }

  async decrement(key) {
    if (!this.ready) return this.fallback.decrement(key);
    try {
      await collection().updateOne({ _id: `${this.prefix}${key}`, hits: { $gt: 0 } }, { $inc: { hits: -1 } });
    } catch {
      await this.fallback.decrement(key);
    }
  }

  async resetKey(key) {
    if (!this.ready) return this.fallback.resetKey(key);
    try {
      await collection().deleteOne({ _id: `${this.prefix}${key}` });
    } catch {
      await this.fallback.resetKey(key);
    }
  }
}

export default MongoRateLimitStore;
