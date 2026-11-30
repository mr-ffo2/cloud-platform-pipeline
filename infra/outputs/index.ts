import * as iam from "../iam";
import * as security from "../security";
import * as storage from "../storage";

/**
 * Stack Outputs Module
 *
 * Exposes key platform attributes, identifiers, and ARNs
 * to downstream consumers, CI/CD pipelines, and Pulumi stack references.
 */

// Security & Encryption Outputs
export const kmsKeyArn = security.platformKmsKeyArn;
export const kmsKeyId = security.platformKmsKeyId;

// S3 Storage Outputs
export const storageBucketName = storage.bucketName;
export const storageBucketArn = storage.bucket.arn;

// IAM & OIDC Outputs for CI/CD
export const githubOidcProviderArn = iam.oidcProviderArn;
export const githubActionsRoleArn = iam.githubActionsRoleArn;
