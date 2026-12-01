import mongoose from "mongoose";
import dotenv from "dotenv";
import http from "node:http";
import app from "./app.js";
import pino from "pino";

dotenv.config();

const logger = pino();
const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;

if (!MONGO_URI) {
  logger.error("MONGO_URI is missing in environment variables.");
  process.exit(1);
}

export let dbReady = false;

const INITIAL_RETRY_DELAY_MS = 3_000;
const MAX_RETRY_DELAY_MS = 60_000;

let isConnecting = false;
let isShuttingDown = false;
let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let listenersRegistered = false;

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleReconnect() {
  if (isShuttingDown || retryTimer || mongoose.connection.readyState === 1) {
    return;
  }

  const delayMs = Math.min(INITIAL_RETRY_DELAY_MS * Math.pow(2, retryAttempt), MAX_RETRY_DELAY_MS);
  retryAttempt += 1;

  logger.warn({ delayMs, attempt: retryAttempt }, "Scheduling MongoDB reconnection attempt");
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connectToDatabase();
  }, delayMs);
  retryTimer.unref();
}

function registerConnectionListeners() {
  if (listenersRegistered) {
    return;
  }
  listenersRegistered = true;

  mongoose.connection.on("connected", () => {
    dbReady = true;
    retryAttempt = 0;
    clearRetryTimer();
    logger.info("MongoDB connection established");
  });

  mongoose.connection.on("reconnected", () => {
    dbReady = true;
    retryAttempt = 0;
    clearRetryTimer();
    logger.info("MongoDB reconnected");
  });

  mongoose.connection.on("disconnected", () => {
    dbReady = false;
    if (!isShuttingDown && !isConnecting) {
      logger.warn("MongoDB disconnected — scheduling reconnect");
      scheduleReconnect();
    }
  });

  mongoose.connection.on("error", (err) => {
    logger.error({ err }, "MongoDB connection error");
  });
}

async function connectToDatabase() {
  if (isShuttingDown || isConnecting || mongoose.connection.readyState === 1) {
    return;
  }

  registerConnectionListeners();
  clearRetryTimer();
  isConnecting = true;

  try {
    await mongoose.connect(MONGO_URI!, {
      maxPoolSize: 5, // max concurrent connections (free-tier friendly)
      minPoolSize: 1, // keep at least 1 warm connection
      socketTimeoutMS: 45_000, // close sockets after 45s of inactivity
      serverSelectionTimeoutMS: 15_000, // allow Atlas M0 wakeup time before retrying
    });
    dbReady = true;
    retryAttempt = 0;
    logger.info("Connected to MongoDB successfully");
  } catch (error) {
    dbReady = false;
    logger.error({ err: error }, "Failed to connect to MongoDB");
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
}

let keepAliveInterval: ReturnType<typeof setInterval> | null = null;

function startKeepAlive() {
  const enabled = process.env.ENABLE_KEEP_ALIVE?.toLowerCase() === "true";
  if (!enabled) {
    logger.info("Keep-alive cron is DISABLED (set ENABLE_KEEP_ALIVE=true to enable)");
    return;
  }

  const FOURTEEN_MINUTES = 14 * 60 * 1000;
  const selfUrl = `http://localhost:${PORT}/api/health`;

  keepAliveInterval = setInterval(() => {
    http
      .get(selfUrl, (res) => {
        logger.debug({ statusCode: res.statusCode }, "Keep-alive ping sent");
        res.resume(); // drain response to free memory
      })
      .on("error", (err) => {
        logger.warn({ err }, "Keep-alive ping failed");
      });
  }, FOURTEEN_MINUTES);

  keepAliveInterval.unref();
  logger.info("Keep-alive cron ENABLED — pinging /api/health every 14 minutes");
}

function setupGracefulShutdown(server: http.Server) {
  const shutdown = async (signal: string) => {
    isShuttingDown = true;
    clearRetryTimer();
    logger.info(`${signal} received — shutting down gracefully`);

    server.close(() => {
      logger.info("HTTP server closed");
    });

    if (keepAliveInterval) {
      clearInterval(keepAliveInterval);
    }

    try {
      await mongoose.connection.close();
      logger.info("MongoDB connection closed");
    } catch (err) {
      logger.error({ err }, "Error closing MongoDB connection");
    }

    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

function startServer() {
  const server = app.listen(PORT, () => {
    logger.info(`Server listening on port ${PORT}`);

    connectToDatabase();

    startKeepAlive();
  });

  setupGracefulShutdown(server);
}

startServer();

