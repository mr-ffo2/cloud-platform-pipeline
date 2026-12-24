import * as compute from "../compute";
import * as iam from "../iam";
import * as networking from "../networking";
import * as security from "../security";
import * as storage from "../storage";

/**
 * Stack Outputs Module
 *
 * Exposes key platform attributes, identifiers, and ARNs
 * to downstream consumers, CI/CD pipelines, and Pulumi stack references.
 */

// Security & Secrets Outputs
export const kmsKeyArn = security.platformKmsKeyArn;
export const kmsKeyId = security.platformKmsKeyId;
export const appSecretArn = security.platformAppSecretArn;

// S3 Storage Outputs
export const storageBucketName = storage.bucketName;
export const storageBucketArn = storage.bucket.arn;

// Networking Outputs
export const vpcId = networking.vpcId;
export const publicSubnetIds = networking.publicSubnetIds;
export const privateSubnetIds = networking.privateSubnetIds;

// IAM & OIDC Outputs for CI/CD & ECS
export const githubOidcProviderArn = iam.oidcProviderArn;
export const githubActionsRoleArn = iam.githubActionsRoleArn;
export const ecsTaskExecutionRoleArn = iam.ecsTaskExecutionRoleArn;
export const ecsTaskRoleArn = iam.ecsTaskRoleArn;

// Compute & Ingress Outputs
export const ecrRepositoryUrl = compute.ecrRepositoryUrl;
export const albDnsName = compute.albDnsName;
export const ecsClusterName = compute.ecsClusterName;
export const ecsServiceName = compute.ecsServiceName;
