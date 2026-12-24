import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { awsRegion, environment, isProd } from "../config";

/**
 * Security & Secrets Module
 *
 * Responsible for:
 * - AWS KMS Customer Managed Keys (CMK) & Key Policies
 * - AWS Secrets Manager dynamic application secrets
 * - Key Rotation & Cryptographic Access Boundaries
 *
 * PRODUCTION BENEFITS:
 * 1. Automatic Annual Key Rotation: Complies with CIS AWS Benchmark 3.8 and SOC 2.
 * 2. Deletion Protection: 30-day waiting period prevents accidental or malicious immediate destruction.
 * 3. Zero Hardcoded Secrets: Runtime secrets live in Secrets Manager, never in Git or container env vars.
 * 4. Auditability: Every encryption and secret read generates an immutable AWS CloudTrail log.
 */

const currentIdentity = aws.getCallerIdentityOutput({});

// Explicit KMS Key Policy allowing AWS Account root administration and CloudWatch Logs encryption
const kmsKeyPolicy = pulumi.all([currentIdentity.accountId]).apply(([accountId]) =>
    JSON.stringify({
        Version: "2012-10-17",
        Statement: [
            {
                Sid: "EnableRootAccountPermissions",
                Effect: "Allow",
                Principal: {
                    AWS: `arn:aws:iam::${accountId}:root`,
                },
                Action: "kms:*",
                Resource: "*",
            },
            {
                // Required so CloudWatch Log Groups (ECS & VPC Flow Logs) can use this CMK
                Sid: "AllowCloudWatchLogsEncryption",
                Effect: "Allow",
                Principal: {
                    Service: `logs.${awsRegion}.amazonaws.com`,
                },
                Action: [
                    "kms:Encrypt*",
                    "kms:Decrypt*",
                    "kms:ReEncrypt*",
                    "kms:GenerateDataKey*",
                    "kms:Describe*",
                ],
                Resource: "*",
                Condition: {
                    ArnLike: {
                        "kms:EncryptionContext:aws:logs:arn": `arn:aws:logs:${awsRegion}:${accountId}:*`,
                    },
                },
            },
        ],
    }),
);

// KMS Customer Managed Key (CMK) for platform-wide encryption and Secrets Manager
export const platformKmsKey = new aws.kms.Key("platform-kms-key", {
    description: `KMS CMK for cloud-platform-pipeline platform encryption [${environment}]`,
    deletionWindowInDays: 30, // Safety window to prevent permanent data loss
    enableKeyRotation: true, // Automatically rotates backing key material every 365 days
    policy: kmsKeyPolicy,
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
        Project: "cloud-platform-pipeline",
        Purpose: "PlatformEncryption",
    },
});

// Human-readable alias for the KMS Key
export const platformKmsKeyAlias = new aws.kms.Alias("platform-kms-key-alias", {
    name: `alias/cloud-platform-pipeline-${environment}`,
    targetKeyId: platformKmsKey.keyId,
});

// =========================================================================
// AWS Secrets Manager: Runtime Application Secret
// =========================================================================
// Generates a cryptographically random secret on AWS without ever storing plaintext credentials in Git.
const generatedApiSecret = aws.secretsmanager.getRandomPasswordOutput({
    passwordLength: 32,
    excludePunctuation: true,
});

export const platformAppSecret = new aws.secretsmanager.Secret("platform-app-secret", {
    name: `cloud-platform-pipeline/${environment}/app-config`,
    description: `Runtime application secrets for platform-api [${environment}]`,
    kmsKeyId: platformKmsKey.arn,
    // In production, retain deleted secrets for 30 days to recover from accidental deletion
    recoveryWindowInDays: isProd ? 30 : 7,
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
        Purpose: "RuntimeAppSecrets",
    },
});

export const platformAppSecretVersion = new aws.secretsmanager.SecretVersion(
    "platform-app-secret-version",
    {
        secretId: platformAppSecret.id,
        secretString: generatedApiSecret.randomPassword.apply((token) =>
            JSON.stringify({
                INTERNAL_API_TOKEN: token,
                SECRET_PROVIDER: "aws-secrets-manager",
            }),
        ),
    },
);

export const platformKmsKeyArn = platformKmsKey.arn;
export const platformKmsKeyId = platformKmsKey.keyId;
export const platformAppSecretArn = platformAppSecret.arn;
