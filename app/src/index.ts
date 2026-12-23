import express, { Request, Response } from "express";
import helmet from "helmet";

/**
 * Production Platform Health & Telemetry Microservice
 *
 * Implements SRE-grade operational patterns:
 * - Helmet for secure HTTP response headers
 * - Liveness probe (/healthz) for container orchestration restarts
 * - Readiness probe (/ready) for load balancer traffic admission
 * - Graceful shutdown handling (SIGTERM/SIGINT) for zero-downtime rolling deployments
 */

const app = express();
const port = parseInt(process.env.PORT || "8080", 10);
const serviceName = process.env.SERVICE_NAME || "platform-api";
const environment = process.env.NODE_ENV || "production";
const commitSha = process.env.GIT_COMMIT_SHA || "local-dev";

// Security Middleware: Set security-focused HTTP headers
app.use(helmet());
app.use(express.json());

// Track service startup time for uptime calculation
const startTime = Date.now();
let isReady = true;

/**
 * Liveness Probe (/healthz)
 * Informs ECS/Kube whether the process is alive.
 * If this fails, the container orchestrator restarts the container.
 */
app.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({
        status: "healthy",
        uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
        timestamp: new Date().toISOString(),
    });
});

/**
 * Readiness Probe (/ready)
 * Informs Application Load Balancers whether the service can accept customer traffic.
 * If dependencies are initializing, this returns 503 so traffic routes to healthy instances.
 */
app.get("/ready", (_req: Request, res: Response) => {
    if (!isReady) {
        res.status(503).json({ status: "not_ready" });
        return;
    }
    res.status(200).json({ status: "ready" });
});

/**
 * Service Info Endpoint (/info)
 * Exposes deployment provenance and versioning for auditability.
 */
app.get("/info", (_req: Request, res: Response) => {
    res.status(200).json({
        service: serviceName,
        environment,
        version: "1.0.0",
        commit: commitSha,
        nodeVersion: process.version,
    });
});

// Root greeting
app.get("/", (_req: Request, res: Response) => {
    res.status(200).json({
        message: "Cloud Platform Pipeline Microservice",
        status: "operational",
    });
});

// Start HTTP Server
const server = app.listen(port, () => {
    console.log(`[${serviceName}] listening on port ${port} in ${environment} mode`);
});

/**
 * Graceful Shutdown Handler
 * When AWS ECS stops a task or performs a rolling update, it sends a SIGTERM.
 * The service stops taking new connections and finishes in-flight requests.
 */
function handleShutdown(signal: string) {
    console.log(`[${signal}] Received shutdown signal. Initiating graceful shutdown...`);
    isReady = false; // Immediately fail readiness checks so ALB stops routing new traffic

    server.close((err) => {
        if (err) {
            console.error("Error during server close:", err);
            process.exit(1);
        }
        console.log("All active connections closed. Exiting process cleanly.");
        process.exit(0);
    });

    // Force exit if connections don't close within 10 seconds
    setTimeout(() => {
        console.error("Forced exit due to timeout on active connections.");
        process.exit(1);
    }, 10000);
}

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));
