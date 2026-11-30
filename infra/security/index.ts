import * as aws from "@pulumi/aws";
import { environment } from "../config";

/**
 * Security & Encryption Module
 *
 * Responsible for:
 * - AWS KMS Customer Managed Keys (CMK)
 * - Platform Encryption Policies
 * - Key Rotation & Cryptographic Access Boundaries
 *
 * PRODUCTION BENEFITS:
 * 1. Automatic Annual Key Rotation: Complies with CIS AWS Benchmark 3.8 and SOC 2.
 * 2. Deletion Protection: 30-day waiting period prevents accidental or malicious immediate destruction.
 * 3. Auditability: Every encryption and decryption request generates an immutable AWS CloudTrail log.
 */

// KMS Customer Managed Key (CMK) for platform-wide encryption and Pulumi state
export const platformKmsKey = new aws.kms.Key(
    "platform-kms-key",
    {
        description: `KMS CMK for cloud-platform-pipeline platform encryption [${environment}]`,
        deletionWindowInDays: 30, // Safety window to prevent permanent data loss
        enableKeyRotation: true, // Automatically rotates backing key material every 365 days
        tags: {
            Environment: environment,
            ManagedBy: "Pulumi",
            Project: "cloud-platform-pipeline",
            Purpose: "PlatformEncryption",
        },
    },
    {
        // Adopts the bootstrapped KMS key so Pulumi manages its lifecycle declaratively
        import: "99ba56e5-304a-412e-8e67-46e44c32b4c8",
    },
);

// Human-readable alias for the KMS Key
export const platformKmsKeyAlias = new aws.kms.Alias(
    "platform-kms-key-alias",
    {
        name: "alias/cloud-platform-pipeline-kms",
        targetKeyId: platformKmsKey.keyId,
    },
    {
        import: "alias/cloud-platform-pipeline-kms",
    },
);

export const platformKmsKeyArn = platformKmsKey.arn;
export const platformKmsKeyId = platformKmsKey.keyId;
