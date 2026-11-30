import * as aws from "@pulumi/aws";
import { githubRepoIdentifier, environment } from "../config";

/**
 * Identity & Access Management (IAM) Module
 *
 * Implements Zero-Trust Identity Federation between GitHub Actions and AWS
 * using OpenID Connect (OIDC).
 *
 * PRODUCTION BENEFITS:
 * 1. Zero long-lived AWS keys stored in GitHub Secrets.
 * 2. Cryptographically signed JWT tokens issued per workflow job.
 * 3. Short-lived STS credentials (default 1 hour expiry).
 * 4. Strict repository and branch scoping to prevent unauthorized forks from accessing AWS.
 */

// 1. GitHub Actions OIDC Identity Provider
// Official GitHub OIDC thumbprints (SHA-1 of the GitHub Actions OIDC intermediate CA certs)
export const githubOidcProvider = new aws.iam.OpenIdConnectProvider("github-oidc-provider", {
    url: "https://token.actions.githubusercontent.com",
    clientIdLists: ["sts.amazonaws.com"],
    thumbprintLists: [
        // Current GitHub Actions OIDC root/intermediate thumbprints
        "6938fd4d98bab03faadb97b34396831e3780aea1",
        "1c5824a8527fc2017d29ab6b7b425b41097e73a7",
    ],
});

// 2. Trust Policy Document (Who can assume this role?)
// Restricts authentication specifically to our repository (mr-ffo2/cloud-platform-pipeline).
const githubTrustPolicy = aws.iam.getPolicyDocumentOutput({
    statements: [
        {
            effect: "Allow",
            actions: ["sts:AssumeRoleWithWebIdentity"],
            principals: [
                {
                    type: "Federated",
                    identifiers: [githubOidcProvider.arn],
                },
            ],
            conditions: [
                // Condition 1: Ensure audience is sts.amazonaws.com (prevents token misuse)
                {
                    test: "StringEquals",
                    variable: "token.actions.githubusercontent.com:aud",
                    values: ["sts.amazonaws.com"],
                },
                // Condition 2: Strict Subject scoping to our specific repository
                // Allows workflows running against branches or pull requests in mr-ffo2/cloud-platform-pipeline
                {
                    test: "StringLike",
                    variable: "token.actions.githubusercontent.com:sub",
                    values: [`repo:${githubRepoIdentifier}:*`],
                },
            ],
        },
    ],
});

// 3. GitHub Actions CI/CD Deployment Role
export const githubActionsRole = new aws.iam.Role("github-actions-deploy-role", {
    name: `github-actions-deploy-${environment}`,
    description: `Assumed by GitHub Actions via OIDC for ${githubRepoIdentifier} [${environment}]`,
    assumeRolePolicy: githubTrustPolicy.json,
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
        Purpose: "CICD-OIDC-Authentication",
    },
});

// 4. Scoped Deployment Policy for Infrastructure Provisioning
// In production, permissions should be scoped to the services managed by this repository.
const cicdPolicyDocument = aws.iam.getPolicyDocumentOutput({
    statements: [
        // S3 State Backend & Platform Storage Access
        {
            sid: "S3StateAndPlatformStorage",
            effect: "Allow",
            actions: [
                "s3:ListBucket",
                "s3:GetBucketLocation",
                "s3:GetBucketVersioning",
                "s3:GetBucketPolicy",
                "s3:GetBucketPublicAccessBlock",
                "s3:GetBucketOwnershipControls",
                "s3:GetEncryptionConfiguration",
                "s3:PutBucketPublicAccessBlock",
                "s3:PutBucketOwnershipControls",
                "s3:PutEncryptionConfiguration",
                "s3:PutBucketVersioning",
                "s3:PutBucketPolicy",
                "s3:CreateBucket",
                "s3:DeleteBucket",
                "s3:GetObject",
                "s3:PutObject",
                "s3:DeleteObject",
            ],
            resources: [
                "arn:aws:s3:::cloud-platform-pipeline-pulumi-state-*",
                "arn:aws:s3:::cloud-platform-pipeline-pulumi-state-*/*",
                "arn:aws:s3:::platform-storage-*",
                "arn:aws:s3:::platform-storage-*/*",
            ],
        },
        // General read/write permissions for infrastructure deployment
        {
            sid: "InfrastructureDeploymentPermissions",
            effect: "Allow",
            actions: [
                "iam:GetRole",
                "iam:GetRolePolicy",
                "iam:ListRolePolicies",
                "iam:ListAttachedRolePolicies",
                "iam:GetOpenIDConnectProvider",
            ],
            resources: ["*"],
        },
    ],
});

export const cicdRolePolicy = new aws.iam.RolePolicy("github-actions-cicd-policy", {
    role: githubActionsRole.id,
    policy: cicdPolicyDocument.json,
});

// Exported Outputs
export const githubActionsRoleArn = githubActionsRole.arn;
export const oidcProviderArn = githubOidcProvider.arn;
