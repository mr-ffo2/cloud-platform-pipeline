import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { appPort, enableNatGateway, environment, logRetentionDays, vpcCidr } from "../config";
import { platformKmsKeyArn } from "../security";

/**
 * Networking Module
 *
 * Responsible for:
 * - Multi-AZ VPC Isolation (Public vs Private Subnets)
 * - Internet Gateway & Conditional NAT Gateway (FinOps toggle)
 * - VPC Flow Logs for network traffic forensics and compliance
 * - Chained Security Groups (ALB -> ECS Fargate least-privilege firewall)
 *
 * PRODUCTION BENEFITS:
 * 1. Defense-in-Depth: Application containers run in Private Subnets with NO public IPs.
 * 2. High Availability: Subnets span 2 Availability Zones (AZs) to survive a single data center outage.
 * 3. Security Group Chaining: ECS tasks reject all traffic except requests originating from the ALB SG.
 * 4. FinOps Cost Control: NAT Gateway can be toggled off in dev (~$32/mo savings) while enabled in prod.
 */

// Dynamically query available AZs in the target AWS region
const azs = aws.getAvailabilityZonesOutput({ state: "available" });

// Derive /24 subnet blocks cleanly from the environment's /16 VPC CIDR (e.g., 10.0 or 10.1)
const cidrPrefix = vpcCidr.split(".").slice(0, 2).join(".");

// =========================================================================
// 1. Virtual Private Cloud (VPC) & Internet Gateway
// =========================================================================
export const vpc = new aws.ec2.Vpc("platform-vpc", {
    cidrBlock: vpcCidr,
    enableDnsSupport: true,
    enableDnsHostnames: true,
    tags: {
        Name: `platform-vpc-${environment}`,
        Environment: environment,
        ManagedBy: "Pulumi",
    },
});

// Secure the VPC's default security group by stripping all ingress/egress rules (CIS AWS Benchmark 5.4)
export const defaultSecurityGroup = new aws.ec2.DefaultSecurityGroup("default-sg-lockdown", {
    vpcId: vpc.id,
    tags: {
        Name: `default-sg-locked-${environment}`,
        Environment: environment,
    },
});

export const internetGateway = new aws.ec2.InternetGateway("platform-igw", {
    vpcId: vpc.id,
    tags: {
        Name: `platform-igw-${environment}`,
        Environment: environment,
    },
});

// =========================================================================
// 2. VPC Flow Logs (Network Audit & Forensics)
// =========================================================================
const flowLogGroup = new aws.cloudwatch.LogGroup("vpc-flow-logs-group", {
    name: `/vpc/cloud-platform-pipeline-${environment}-flow-logs`,
    retentionInDays: logRetentionDays,
    kmsKeyId: platformKmsKeyArn,
    tags: {
        Environment: environment,
        Purpose: "NetworkAudit",
    },
});

const flowLogRole = new aws.iam.Role("vpc-flow-log-role", {
    name: `vpc-flow-log-role-${environment}`,
    assumeRolePolicy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
            {
                Effect: "Allow",
                Principal: { Service: "vpc-flow-logs.amazonaws.com" },
                Action: "sts:AssumeRole",
            },
        ],
    }),
});

new aws.iam.RolePolicy("vpc-flow-log-policy", {
    role: flowLogRole.id,
    policy: pulumi.output(flowLogGroup.arn).apply((logArn) =>
        JSON.stringify({
            Version: "2012-10-17",
            Statement: [
                {
                    Effect: "Allow",
                    Action: [
                        "logs:CreateLogStream",
                        "logs:PutLogEvents",
                        "logs:DescribeLogGroups",
                        "logs:DescribeLogStreams",
                    ],
                    Resource: `${logArn}:*`,
                },
            ],
        }),
    ),
});

export const vpcFlowLog = new aws.ec2.FlowLog("platform-vpc-flow-log", {
    vpcId: vpc.id,
    trafficType: "ALL",
    iamRoleArn: flowLogRole.arn,
    logDestination: flowLogGroup.arn,
    logDestinationType: "cloud-watch-logs",
    tags: {
        Name: `platform-vpc-flow-log-${environment}`,
        Environment: environment,
    },
});

// =========================================================================
// 3. Multi-AZ Subnets (2 Public + 2 Private)
// =========================================================================
export const publicSubnetA = new aws.ec2.Subnet("public-subnet-a", {
    vpcId: vpc.id,
    cidrBlock: `${cidrPrefix}.1.0/24`,
    availabilityZone: azs.names[0],
    // Security: Do not auto-assign public IPs to instances launched here; ALB manages its own public ENIs
    mapPublicIpOnLaunch: false,
    tags: {
        Name: `platform-public-a-${environment}`,
        Tier: "Public",
        Environment: environment,
    },
});

export const publicSubnetB = new aws.ec2.Subnet("public-subnet-b", {
    vpcId: vpc.id,
    cidrBlock: `${cidrPrefix}.2.0/24`,
    availabilityZone: azs.names[1],
    mapPublicIpOnLaunch: false,
    tags: {
        Name: `platform-public-b-${environment}`,
        Tier: "Public",
        Environment: environment,
    },
});

export const privateSubnetA = new aws.ec2.Subnet("private-subnet-a", {
    vpcId: vpc.id,
    cidrBlock: `${cidrPrefix}.101.0/24`,
    availabilityZone: azs.names[0],
    mapPublicIpOnLaunch: false,
    tags: {
        Name: `platform-private-a-${environment}`,
        Tier: "Private",
        Environment: environment,
    },
});

export const privateSubnetB = new aws.ec2.Subnet("private-subnet-b", {
    vpcId: vpc.id,
    cidrBlock: `${cidrPrefix}.102.0/24`,
    availabilityZone: azs.names[1],
    mapPublicIpOnLaunch: false,
    tags: {
        Name: `platform-private-b-${environment}`,
        Tier: "Private",
        Environment: environment,
    },
});

// =========================================================================
// 4. Route Tables & FinOps-Aware NAT Gateway
// =========================================================================
export const publicRouteTable = new aws.ec2.RouteTable("public-rt", {
    vpcId: vpc.id,
    routes: [
        {
            cidrBlock: "0.0.0.0/0",
            gatewayId: internetGateway.id,
        },
    ],
    tags: {
        Name: `platform-public-rt-${environment}`,
        Environment: environment,
    },
});

new aws.ec2.RouteTableAssociation("public-rta-a", {
    subnetId: publicSubnetA.id,
    routeTableId: publicRouteTable.id,
});

new aws.ec2.RouteTableAssociation("public-rta-b", {
    subnetId: publicSubnetB.id,
    routeTableId: publicRouteTable.id,
});

// Private Route Table (routes outbound internet traffic via NAT Gateway only when enabled)
export const privateRouteTable = new aws.ec2.RouteTable("private-rt", {
    vpcId: vpc.id,
    tags: {
        Name: `platform-private-rt-${environment}`,
        Environment: environment,
    },
});

new aws.ec2.RouteTableAssociation("private-rta-a", {
    subnetId: privateSubnetA.id,
    routeTableId: privateRouteTable.id,
});

new aws.ec2.RouteTableAssociation("private-rta-b", {
    subnetId: privateSubnetB.id,
    routeTableId: privateRouteTable.id,
});

// Conditional NAT Gateway: enabled in prod, optional in dev to prevent ~$32/mo idle charges
if (enableNatGateway) {
    const natEip = new aws.ec2.Eip("nat-eip", {
        domain: "vpc",
        tags: {
            Name: `platform-nat-eip-${environment}`,
            Environment: environment,
        },
    });

    const natGateway = new aws.ec2.NatGateway("platform-nat-gw", {
        allocationId: natEip.id,
        subnetId: publicSubnetA.id,
        tags: {
            Name: `platform-nat-gw-${environment}`,
            Environment: environment,
        },
    });

    new aws.ec2.Route("private-nat-route", {
        routeTableId: privateRouteTable.id,
        destinationCidrBlock: "0.0.0.0/0",
        natGatewayId: natGateway.id,
    });
}

// =========================================================================
// 5. Chained Security Groups (Zero Direct Public Access to Containers)
// =========================================================================

// Outer Firewall: Application Load Balancer Security Group
export const albSecurityGroup = new aws.ec2.SecurityGroup("alb-sg", {
    name: `platform-alb-sg-${environment}`,
    description: "Public ingress firewall for Application Load Balancer",
    vpcId: vpc.id,
    tags: {
        Name: `platform-alb-sg-${environment}`,
        Environment: environment,
    },
});

// Inner Firewall: ECS Fargate Container Security Group
export const ecsSecurityGroup = new aws.ec2.SecurityGroup("ecs-tasks-sg", {
    name: `platform-ecs-sg-${environment}`,
    description: "Strict container firewall allowing ingress ONLY from ALB Security Group",
    vpcId: vpc.id,
    tags: {
        Name: `platform-ecs-sg-${environment}`,
        Environment: environment,
    },
});

// ALB Ingress: Allow HTTP (80) and HTTPS (443) from public internet
new aws.vpc.SecurityGroupIngressRule("alb-ingress-http", {
    securityGroupId: albSecurityGroup.id,
    description: "Allow public HTTP ingress (redirect to HTTPS when ACM domain attached)",
    ipProtocol: "tcp",
    fromPort: 80,
    toPort: 80,
    cidrIpv4: "0.0.0.0/0",
});

new aws.vpc.SecurityGroupIngressRule("alb-ingress-https", {
    securityGroupId: albSecurityGroup.id,
    description: "Allow public HTTPS ingress",
    ipProtocol: "tcp",
    fromPort: 443,
    toPort: 443,
    cidrIpv4: "0.0.0.0/0",
});

// ALB Egress: Strictly forward ONLY to ECS tasks on appPort (8080)
new aws.vpc.SecurityGroupEgressRule("alb-egress-to-ecs", {
    securityGroupId: albSecurityGroup.id,
    description: "Forward traffic only to ECS container security group",
    ipProtocol: "tcp",
    fromPort: appPort,
    toPort: appPort,
    referencedSecurityGroupId: ecsSecurityGroup.id,
});

// ECS Ingress: Security Group Chaining — ONLY accept traffic originating from the ALB
new aws.vpc.SecurityGroupIngressRule("ecs-ingress-from-alb", {
    securityGroupId: ecsSecurityGroup.id,
    description: "Accept app traffic strictly from ALB Security Group",
    ipProtocol: "tcp",
    fromPort: appPort,
    toPort: appPort,
    referencedSecurityGroupId: albSecurityGroup.id,
});

// ECS Egress: Allow outbound HTTPS (443) to pull ECR images, fetch Secrets Manager, and ship logs
new aws.vpc.SecurityGroupEgressRule("ecs-egress-https", {
    securityGroupId: ecsSecurityGroup.id,
    description: "Allow outbound HTTPS for ECR, Secrets Manager, and CloudWatch APIs",
    ipProtocol: "tcp",
    fromPort: 443,
    toPort: 443,
    cidrIpv4: "0.0.0.0/0",
});

export const vpcId = vpc.id;
export const publicSubnetIds = [publicSubnetA.id, publicSubnetB.id];
export const privateSubnetIds = [privateSubnetA.id, privateSubnetB.id];
