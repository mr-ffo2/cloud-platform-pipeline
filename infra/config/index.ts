import * as pulumi from "@pulumi/pulumi";

/**
 * Platform Configuration Module
 *
 * Centralizes all stack configurations and multi-environment metadata.
 * Values can be overridden per stack via `pulumi config set <key> <value>`
 * or inside Pulumi.<stack>.yaml.
 */

const config = new pulumi.Config();

// Stack and Environment metadata
export const environment = pulumi.getStack(); // e.g., 'dev', 'staging', 'prod'
export const isProd = environment === "prod";
export const awsRegion = new pulumi.Config("aws").require("region");

// GitHub Repository settings for OIDC Identity Federation
export const githubOrg = config.get("githubOrg") || "mr-ffo2";
export const githubRepo = config.get("githubRepo") || "cloud-platform-pipeline";
export const githubRepoIdentifier = `${githubOrg}/${githubRepo}`;

// Multi-Environment Networking Configuration
// Non-overlapping CIDRs allow future VPC Peering or AWS Transit Gateway without IP conflicts
export const vpcCidr = config.get("vpcCidr") || (isProd ? "10.1.0.0/16" : "10.0.0.0/16");

// FinOps Toggle: NAT Gateways bill ~$32/mo per AZ even with zero traffic.
// Enabled in production for private-subnet outbound reliability; disabled by default in dev to save cost.
export const enableNatGateway = config.getBoolean("enableNatGateway") ?? isProd;

// Multi-Environment Compute Configuration (ECS Fargate)
export const appName = config.get("appName") || "platform-api";
export const appPort = config.getNumber("appPort") ?? 8080;
export const desiredCount = config.getNumber("desiredCount") ?? (isProd ? 2 : 1);
export const taskCpu = config.get("taskCpu") || (isProd ? "512" : "256");
export const taskMemory = config.get("taskMemory") || (isProd ? "1024" : "512");
export const containerImageTag = config.get("containerImageTag") || "latest";

// Observability & Retention Configuration
export const logRetentionDays = config.getNumber("logRetentionDays") ?? (isProd ? 90 : 14);
