import express, { type Request, type Response } from "express";
import { createApiRouter } from "./routes.js";
import { getDefaultAppServices, type AppServices } from "./services.js";

export function createApp(services?: AppServices) {
  const app = express();

  app.use((request: Request, response: Response, next) => {
    const origin = request.get("Origin");
    if (origin) {
      response.vary("Origin");
    }

    if (origin === "http://localhost:5173") {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }

    if (request.method === "OPTIONS") {
      response.sendStatus(origin === "http://localhost:5173" ? 204 : 403);
      return;
    }

    next();
  });

  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_request: Request, response: Response) => {
    response.json({ status: "ok" });
  });

  app.use("/api", createApiRouter(() => services ?? getDefaultAppServices()));

  app.use((error: unknown, _request: Request, response: Response, next: (error?: unknown) => void) => {
    if (response.headersSent) {
      next(error);
      return;
    }

    const status =
      typeof error === "object" && error !== null && "status" in error && error.status === 400
        ? 400
        : 500;
    response.status(status).json({
      error: status === 400 ? "Invalid request body." : "The API request failed.",
    });
  });

  return app;
}
