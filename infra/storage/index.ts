import * as aws from "@pulumi/aws";

/**
 * Storage Module
 *
 * Responsible for:
 * - S3 buckets
 * - Object storage security
 * - Versioning
 * - Lifecycle management
 * - Future backup policies
 */

export const bucket = new aws.s3.Bucket("platform-storage", {
    forceDestroy: false,
});

export const publicAccessBlock = new aws.s3.BucketPublicAccessBlock(
    "platform-storage-public-access-block",
    {
        bucket: bucket.id,
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
    },
);

export const ownershipControls = new aws.s3.BucketOwnershipControls(
    "platform-storage-ownership-controls",
    {
        bucket: bucket.id,
        rule: {
            objectOwnership: "BucketOwnerEnforced",
        },
    },
);

export const encryption = new aws.s3.BucketServerSideEncryptionConfigurationV2(
    "platform-storage-encryption",
    {
        bucket: bucket.id,
        rules: [
            {
                applyServerSideEncryptionByDefault: {
                    sseAlgorithm: "AES256",
                },
            },
        ],
    },
);

export const versioning = new aws.s3.BucketVersioningV2("platform-storage-versioning", {
    bucket: bucket.id,
    versioningConfiguration: {
        status: "Enabled",
    },
});

export const bucketName = bucket.id;
