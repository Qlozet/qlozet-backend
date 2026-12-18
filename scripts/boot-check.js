/**
 * Boots the built app (dist/) far enough to resolve every module, provider
 * and controller, against a throwaway in-memory Mongo. Catches the
 * "Nest can't resolve dependencies" class of error that unit tests miss and
 * that otherwise only shows up as a failed Fly release.
 *
 *   npm run build && npm run check:boot
 *
 * It never touches real services: Mongo is in-memory, Redis points at a
 * closed local port, and required provider settings get dummy values.
 */
const { MongoMemoryServer } = require('mongodb-memory-server');

(async () => {
  const mongo = await MongoMemoryServer.create();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGO_URI: mongo.getUri(),
    REDIS_URL: 'redis://127.0.0.1:6399',
    SHIPBUBBLE_BASE_URL: 'http://localhost.invalid',
    SHIPBUBBLE_API_KEY: 'boot-check',
  });
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/src/app.module');
  const timer = setTimeout(() => {
    console.error('boot-check: timed out');
    process.exit(2);
  }, 90_000);
  try {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error'],
      abortOnError: false,
    });
    clearTimeout(timer);
    console.log('boot-check: OK');
    await app.close().catch(() => undefined);
    process.exit(0);
  } catch (err) {
    console.error('boot-check: FAILED:', err && err.message);
    process.exit(1);
  }
})();
