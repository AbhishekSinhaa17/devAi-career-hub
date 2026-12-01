import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";

const CONNECTING_WAIT_MS = 8_000;

function sendDbUnavailable(res: Response) {
  if (res.headersSent) {
    return;
  }

  res.status(503)
    .set("Retry-After", "3")
    .json({
      status: "error",
      code: "SERVICE_UNAVAILABLE",
      message: "Database is not ready yet. Please retry shortly.",
      retryAfterSeconds: 3,
    });
}

/**
 * Returns 503 Service Unavailable when MongoDB is not connected.
 * If Mongoose is actively connecting (readyState === 2, e.g. during cold-start
 * or OAuth callback right after server boot), briefly waits for the connection
 * before failing with 503.
 *
 * Routes that don't touch the DB (e.g. health check, OAuth redirect to
 * Google) should NOT use this middleware.
 */
export function requireDbReady(req: Request, res: Response, next: NextFunction) {
  const state = mongoose.connection.readyState;

  if (state === 1) {
    return next();
  }

  if (state !== 2) {
    return sendDbUnavailable(res);
  }

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    mongoose.connection.off("connected", onConnected);
    mongoose.connection.off("error", onFailed);
    mongoose.connection.off("disconnected", onFailed);
    res.off("close", onClientClosed);
  };

  const onConnected = () => {
    if (settled) return;
    settled = true;
    cleanup();
    next();
  };

  const onFailed = () => {
    if (settled) return;
    settled = true;
    cleanup();
    sendDbUnavailable(res);
  };

  const onClientClosed = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };

  mongoose.connection.on("connected", onConnected);
  mongoose.connection.on("error", onFailed);
  mongoose.connection.on("disconnected", onFailed);
  res.on("close", onClientClosed);

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    if (mongoose.connection.readyState === 1) {
      next();
    } else {
      sendDbUnavailable(res);
    }
  }, CONNECTING_WAIT_MS);
}
