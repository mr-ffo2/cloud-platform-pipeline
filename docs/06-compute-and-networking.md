# Phase 3: Core Multi-Environment Infrastructure (VPC, Secrets Manager, ECR & ECS Fargate)

## 1. The Production Problems Solved

### Problem 1: Deploying Into the AWS Default VPC

Beginner deployments drop containers and servers directly into AWS's default VPC with public IP addresses.

- **Why this fails in production**: Workloads are exposed directly to automated internet port scanners, credential stuffing, and DDoS amplification. There is no network boundary separating public load balancers from internal application compute.

### Problem 2: Hardcoding Secrets in Task Environment Variables

Passing API keys or database credentials via plain `environment: [...]` variables in an ECS Task Definition exposes secrets in plaintext inside:

- The AWS Management Console
- `aws ecs describe-task-definition` outputs
- Pulumi / Terraform state snapshots

### Problem 3: NAT Gateway Cost Traps & EKS Over-Engineering

- **EKS Bloat**: Running Amazon EKS costs **\$73/month per cluster** for the Kubernetes control plane alone, before launching a single EC2 worker node.
- **NAT Gateway Idle Costs**: A NAT Gateway bills **~\$32/month per AZ** even when zero packets traverse it. Keeping NAT Gateways permanently running in non-production (`dev`) environments burns budget unnecessarily.

---

## 2. Technology Trade-Off Matrix

| Architectural Area      | Alternative Not Chosen          | Our Production Choice                              | Why Our Choice Wins in Production                                                                                                                                                                        |
| :---------------------- | :------------------------------ | :------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Compute Layer**       | **Amazon EKS** / **EC2**        | **AWS ECS Fargate**                                | Zero Linux OS patching (unlike EC2) and **\$0 control-plane fee** (unlike EKS). Provides identical enterprise primitives (Task Definitions, IAM isolation, ALB target groups, multi-AZ rolling deploys). |
| **Network Topology**    | Default VPC (Public IPs)        | **Custom Multi-AZ VPC (Public + Private Subnets)** | Only the Application Load Balancer sits in Public Subnets. ECS Fargate containers run strictly in **Private Subnets** (`assignPublicIp: false`) with zero direct internet exposure.                      |
| **Egress Cost Control** | Always-on Multi-AZ NAT Gateways | **FinOps `enableNatGateway` Toggle**               | Enabled in `prod` (`10.1.0.0/16`) for private subnet outbound resilience; disabled by default in `dev` (`10.0.0.0/16`) to eliminate idle hourly charges.                                                 |
| **Secrets Injection**   | Plaintext Env Vars / `.env`     | **AWS Secrets Manager + KMS CMK**                  | Secrets are generated dynamically via `getRandomPasswordOutput`, encrypted at rest with our KMS key, and injected at container boot—never stored in Git.                                                 |
| **Container Registry**  | Public Docker Hub               | **Amazon ECR (Immutable + Scan)**                  | Immutable tags prevent overwriting signed artifacts (`v1.0.0` or commit SHAs); `scanOnPush` automatically flags CVEs upon upload.                                                                        |

---

## 3. Multi-AZ Network & Compute Architecture

```mermaid
flowchart TB
    Internet(["🌐 Public Internet"])

    subgraph VPC["Custom Multi-AZ VPC (dev: 10.0.0.0/16 | prod: 10.1.0.0/16)"]
        IGW["Internet Gateway"]

        subgraph PublicSubnets["Public Subnets (AZ-a & AZ-b)"]
            ALB["Application Load Balancer (ALB)<br/>SG: Allow 80/443 from 0.0.0.0/0<br/>dropInvalidHeaderFields: true"]
            NAT["Conditional NAT Gateway<br/>(prod=true | dev=false)"]
        end

        subgraph PrivateSubnets["Private Subnets (AZ-a & AZ-b)"]
            ECS1["ECS Fargate Task (AZ-a)<br/>platform-api :8080<br/>SG: Allow ONLY from ALB SG"]
            ECS2["ECS Fargate Task (AZ-b)<br/>platform-api :8080<br/>SG: Allow ONLY from ALB SG"]
        end
    end

    subgraph AWSServices["Supporting Security & Telemetry"]
        ECR["Amazon ECR<br/>(Immutable Tags + KMS)"]
        SM["AWS Secrets Manager<br/>(KMS Encrypted)"]
        CW["CloudWatch Log Groups<br/>(App Logs + VPC Flow Logs)"]
    end

    Internet --> IGW --> ALB
    ALB -- "Health Check: /ready<br/>Traffic: :8080" --> ECS1
    ALB -- "Health Check: /ready<br/>Traffic: :8080" --> ECS2
    ECR -. "Pull Image (Execution Role)" .-> ECS1
    SM -. "Inject Secret (Execution Role)" .-> ECS1
    ECS1 -. "Structured Logs" .-> CW
    ECS1 -. "Read S3 Storage (Task Role)" .-> S3[("Platform S3")]
```

---

## 4. Deep Dive: Critical Production Patterns Implemented

### 1. Security Group Chaining (`infra/networking/index.ts`)

Instead of exposing container port `8080` to `0.0.0.0/0`, we chain two distinct firewalls:

1. **Outer Door (`albSecurityGroup`)**: Accepts public HTTP/HTTPS (`80`/`443`) from `0.0.0.0/0`, and restricts **egress** strictly to `ecsSecurityGroup` on port `8080`.
2. **Inner VIP Door (`ecsSecurityGroup`)**: Allows **ingress** on port `8080` **only from `albSecurityGroup.id`**. Even if an attacker discovers a container's private IP, direct connections bypass nothing and are dropped at the network interface.

### 2. Execution Role vs. Task Role (`infra/iam/index.ts`)

Separating infrastructure-plane permissions from application-plane permissions is a core AWS least-privilege best practice:

- **ECS Task Execution Role (`platform-ecs-execution-<env>`)**: Used by the AWS ECS agent _before_ the container boots to pull images from ECR, push logs to CloudWatch, and decrypt/fetch secrets from Secrets Manager.
- **ECS Task Role (`platform-ecs-task-<env>`)**: Used by the running Node.js code _at runtime_ (e.g., scoped read-only access to `platform-storage`). Your application code cannot pull ECR images or modify ECS infrastructure.

### 3. Multi-Environment Isolation (`Pulumi.dev.yaml` vs `Pulumi.prod.yaml`)

| Configuration Key              | `dev` Environment | `prod` Environment | Why                                                                                       |
| :----------------------------- | :---------------- | :----------------- | :---------------------------------------------------------------------------------------- |
| **`vpcCidr`**                  | `10.0.0.0/16`     | `10.1.0.0/16`      | Non-overlapping CIDRs permit future VPC peering or Transit Gateway without IP collisions. |
| **`desiredCount`**             | `1`               | `2`                | Multi-AZ active-active redundancy in `prod`.                                              |
| **`enableNatGateway`**         | `false`           | `true`             | Eliminates ~\$32/mo idle NAT cost in `dev`.                                               |
| **`logRetentionDays`**         | `14`              | `90`               | Balances debugging convenience with compliance & CloudWatch storage cost.                 |
| **`enableDeletionProtection`** | `false`           | `true`             | Prevents accidental ALB / ECR / secret destruction in `prod`.                             |

### 4. Container Hardening & Auto-Rollback (`infra/compute/index.ts`)

- **`readonlyRootFilesystem: true`** and **`user: "1000"`**: Prevents runtime binary tampering inside the container.
- **`deploymentCircuitBreaker: { enable: true, rollback: true }`**: Automatically halts broken deployments and rolls back to the last healthy revision if tasks fail `/ready` health checks.
- **Graceful Drain Alignment**: ALB `deregistrationDelay: 30` aligns with our Node.js app's `SIGTERM` handler, which flips `/ready` to `503` while finishing in-flight requests.

---

## 5. What We Learned & Key Takeaways

1. **Chained Security Groups**: Never allow `0.0.0.0/0` directly onto backend compute tiers; reference the Load Balancer's Security Group ID instead.
2. **Execution vs. Task IAM Roles**: Isolate ECS agent permissions (pulling images, reading Secrets Manager) from runtime application permissions.
3. **KMS Key Policies for CloudWatch**: CloudWatch Log Groups require an explicit `logs.<region>.amazonaws.com` statement in the KMS Key Policy before encryption works.
4. **Non-Overlapping Multi-Env CIDRs**: Planning distinct `10.0.0.0/16` (`dev`) and `10.1.0.0/16` (`prod`) blocks early avoids painful network re-architecture later.
