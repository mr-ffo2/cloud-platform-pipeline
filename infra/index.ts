/**
 * Cloud Platform Infrastructure Orchestrator
 *
 * This file is the entry point for the entire platform.
 *
 * It should NEVER contain raw cloud resources directly.
 * Its sole responsibility is to compose, orchestrate,
 * and export outputs from independent platform infrastructure modules.
 */

import "./config";
import "./security";
import "./storage";
import "./networking";
import "./iam";
import "./compute";

// Re-export stack outputs for downstream consumers and CI/CD pipelines
export * from "./outputs";
