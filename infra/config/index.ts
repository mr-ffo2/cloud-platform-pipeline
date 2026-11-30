import * as pulumi from "@pulumi/pulumi";

/**
 * Platform Configuration Module
 *
 * Centralizes all stack configurations and environment metadata.
 * Values can be overridden via `pulumi config set <key> <value>`.
 */

const config = new pulumi.Config();

// Stack and Environment metadata
export const environment = pulumi.getStack(); // e.g., 'dev', 'staging', 'prod'
export const awsRegion = new pulumi.Config("aws").require("region");

// GitHub Repository settings for OIDC Identity Federation
export const githubOrg = config.get("githubOrg") || "mr-ffo2";
export const githubRepo = config.get("githubRepo") || "cloud-platform-pipeline";

// Full GitHub repository identifier (owner/repo)
export const githubRepoIdentifier = `${githubOrg}/${githubRepo}`;
