import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import {
    appName,
    appPort,
    awsRegion,
    containerImageTag,
    desiredCount,
    environment,
    isProd,
    logRetentionDays,
    taskCpu,
    taskMemory,
} from "../config";
import { ecsTaskExecutionRoleArn, ecsTaskRoleArn } from "../iam";
import {
    albSecurityGroup,
    ecsSecurityGroup,
    privateSubnetIds,
    publicSubnetIds,
    vpcId,
} from "../networking";
import { platformAppSecretArn, platformKmsKeyArn } from "../security";

/**
 * Compute & Ingress Module (ECR, ALB, ECS Fargate)
 *
 * Responsible for:
 * - Amazon ECR private container registry (immutable tags + scan-on-push + KMS)
 * - Application Load Balancer (public ingress) wired to microservice /ready probe
 * - Serverless ECS Fargate Cluster, Task Definition, and Auto-Rollback Service
 *
 * PRODUCTION BENEFITS:
 * 1. Zero Server Patching: Fargate manages host OS & container runtime isolation.
 * 2. Supply Chain Integrity: Immutable ECR tags prevent silent image tag overwrites.
 * 3. Private Isolation: Tasks run in Private Subnets with assignPublicIp=false.
 * 4. Automated Rollback: ECS Deployment Circuit Breaker halts and rolls back bad releases.
 */

// =========================================================================
// 1. Amazon ECR Private Container Registry
// =========================================================================
export const ecrRepository = new aws.ecr.Repository("app-ecr-repo", {
    name: `cloud-platform-pipeline-${appName}-${environment}`,
    // Immutable tags prevent overwriting e.g. 'v1.0.0' or a commit SHA after signing
    imageTagMutability: "IMMUTABLE",
    imageScanningConfiguration: {
        scanOnPush: true,
    },
    encryptionConfigurations: [
        {
            encryptionType: "KMS",
            kmsKey: platformKmsKeyArn,
        },
    ],
    forceDelete: !isProd, // Protect production images from accidental repository deletion
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
        Purpose: "ContainerRegistry",
    },
});

// FinOps: Expire untagged/dangling layers after 7 days and retain only the 10 newest images
export const ecrLifecyclePolicy = new aws.ecr.LifecyclePolicy("app-ecr-lifecycle", {
    repository: ecrRepository.name,
    policy: JSON.stringify({
        rules: [
            {
                rulePriority: 1,
                description: "Expire untagged images after 7 days",
                selection: {
                    tagStatus: "untagged",
                    countType: "sinceImagePushed",
                    countUnit: "days",
                    countNumber: 7,
                },
                action: { type: "expire" },
            },
            {
                rulePriority: 2,
                description: "Keep only last 10 tagged images",
                selection: {
                    tagStatus: "any",
                    countType: "imageCountMoreThan",
                    countNumber: 10,
                },
                action: { type: "expire" },
            },
        ],
    }),
});

// =========================================================================
// 2. CloudWatch Log Group (KMS-Encrypted Container Logs)
// =========================================================================
export const ecsLogGroup = new aws.cloudwatch.LogGroup("ecs-app-log-group", {
    name: `/ecs/cloud-platform-pipeline/${environment}/${appName}`,
    retentionInDays: logRetentionDays,
    kmsKeyId: platformKmsKeyArn,
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
        Purpose: "ApplicationLogs",
    },
});

// =========================================================================
// 3. Application Load Balancer (ALB) & Readiness Health Check
// =========================================================================
export const alb = new aws.lb.LoadBalancer("platform-alb", {
    name: `platform-alb-${environment}`,
    internal: false,
    loadBalancerType: "application",
    securityGroups: [albSecurityGroup.id],
    subnets: publicSubnetIds,
    // Security hardening: reject malformed HTTP headers (prevents HTTP request smuggling)
    dropInvalidHeaderFields: true,
    enableDeletionProtection: isProd,
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
        Purpose: "PublicIngress",
    },
});

export const albTargetGroup = new aws.lb.TargetGroup("platform-tg", {
    name: `platform-tg-${environment}`,
    port: appPort,
    protocol: "HTTP",
    vpcId: vpcId,
    targetType: "ip", // Mandatory for ECS Fargate 'awsvpc' networking
    // Matches our app's graceful shutdown drain window (SIGTERM -> 503 on /ready)
    deregistrationDelay: 30,
    healthCheck: {
        enabled: true,
        path: "/ready",
        port: "traffic-port",
        protocol: "HTTP",
        healthyThreshold: 2,
        unhealthyThreshold: 3,
        interval: 30,
        timeout: 5,
        matcher: "200",
    },
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
    },
});

// Production Note: Once a Route 53 domain & ACM TLS certificate are attached,
// port 80 switches to a permanent 301 HTTPS redirect and port 443 terminates TLS.
export const albHttpListener = new aws.lb.Listener("platform-http-listener", {
    loadBalancerArn: alb.arn,
    port: 80,
    protocol: "HTTP",
    defaultActions: [
        {
            type: "forward",
            targetGroupArn: albTargetGroup.arn,
        },
    ],
});

// =========================================================================
// 4. ECS Cluster, Fargate Task Definition & Service
// =========================================================================
export const ecsCluster = new aws.ecs.Cluster("platform-ecs-cluster", {
    name: `cloud-platform-cluster-${environment}`,
    settings: [
        {
            name: "containerInsights",
            value: "enabled",
        },
    ],
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
    },
});

export const taskDefinition = new aws.ecs.TaskDefinition("platform-api-task", {
    family: `${appName}-${environment}`,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: taskCpu,
    memory: taskMemory,
    executionRoleArn: ecsTaskExecutionRoleArn,
    taskRoleArn: ecsTaskRoleArn,
    containerDefinitions: pulumi
        .all([ecrRepository.repositoryUrl, ecsLogGroup.name, platformAppSecretArn])
        .apply(([repoUrl, logGroupName, secretArn]) =>
            JSON.stringify([
                {
                    name: appName,
                    image: `${repoUrl}:${containerImageTag}`,
                    essential: true,
                    user: "1000", // Matches non-root 'node' UID in app/Dockerfile
                    readonlyRootFilesystem: true, // Prevents runtime tampering of container OS files
                    portMappings: [
                        {
                            containerPort: appPort,
                            hostPort: appPort,
                            protocol: "tcp",
                        },
                    ],
                    // Non-sensitive configuration only
                    environment: [
                        { name: "NODE_ENV", value: isProd ? "production" : "development" },
                        { name: "PORT", value: String(appPort) },
                        { name: "SERVICE_NAME", value: appName },
                        { name: "GIT_COMMIT_SHA", value: containerImageTag },
                    ],
                    // Sensitive runtime secrets injected dynamically by ECS Execution Role
                    secrets: [
                        {
                            name: "APP_SECRETS_JSON",
                            valueFrom: secretArn,
                        },
                    ],
                    healthCheck: {
                        command: [
                            "CMD-SHELL",
                            `wget -qO- http://localhost:${appPort}/healthz || exit 1`,
                        ],
                        interval: 30,
                        timeout: 5,
                        retries: 3,
                        startPeriod: 15,
                    },
                    logConfiguration: {
                        logDriver: "awslogs",
                        options: {
                            "awslogs-group": logGroupName,
                            "awslogs-region": awsRegion,
                            "awslogs-stream-prefix": appName,
                        },
                    },
                },
            ]),
        ),
    tags: {
        Environment: environment,
        ManagedBy: "Pulumi",
    },
});

export const ecsService = new aws.ecs.Service(
    "platform-api-service",
    {
        name: `${appName}-service-${environment}`,
        cluster: ecsCluster.arn,
        taskDefinition: taskDefinition.arn,
        desiredCount: desiredCount,
        launchType: "FARGATE",
        platformVersion: "LATEST",
        healthCheckGracePeriodSeconds: 60,
        networkConfiguration: {
            subnets: privateSubnetIds,
            securityGroups: [ecsSecurityGroup.id],
            // Security: Containers never receive public IP addresses
            assignPublicIp: false,
        },
        loadBalancers: [
            {
                targetGroupArn: albTargetGroup.arn,
                containerName: appName,
                containerPort: appPort,
            },
        ],
        // Built-in Progressive Safety: Automatically rolls back deployments that fail health checks
        deploymentCircuitBreaker: {
            enable: true,
            rollback: true,
        },
        tags: {
            Environment: environment,
            ManagedBy: "Pulumi",
        },
    },
    {
        dependsOn: [albHttpListener],
    },
);

export const ecrRepositoryUrl = ecrRepository.repositoryUrl;
export const albDnsName = alb.dnsName;
export const ecsClusterName = ecsCluster.name;
export const ecsServiceName = ecsService.name;
