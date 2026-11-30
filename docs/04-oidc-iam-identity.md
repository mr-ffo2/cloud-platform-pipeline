# Phase 1: Zero-Trust CI/CD Identity with GitHub Actions OIDC and AWS IAM

## 1. The Production Problem

In traditional and novice cloud deployments, teams often automate CI/CD using static AWS credentials:

```text
AWS IAM User (e.g. "ci-user")
       |
       +---> Generates AWS_ACCESS_KEY_ID & AWS_SECRET_ACCESS_KEY
                   |
                   v
       Pasted into GitHub Repository Secrets
                   |
                   v
       GitHub Actions Workflow reads static secrets to deploy
```

While this works for simple hobby projects, it introduces catastrophic risks in a **production environment**:

### Risk 1: High Blast Radius of Credential Leakage

Static IAM access keys **never expire** unless an engineer manually rotates or revokes them. If a third-party GitHub Action is compromised (supply chain attack), a logging statement inadvertently prints `$AWS_SECRET_ACCESS_KEY`, or repository secrets are exposed, an attacker gains permanent, uninterrupted access to the AWS account.

### Risk 2: Compliance Violations & Rotation Fatigue

Industry compliance standards (**SOC 2, ISO 27001, PCI-DSS, CIS AWS Foundations Benchmark**) mandate rotating access keys at least every 90 days. In practice:

- Rotating keys across dozens of repositories causes deployment downtime.
- Teams often disable key rotation to avoid breaking pipelines.
- Old, forgotten keys remain active indefinitely in AWS IAM ("zombie credentials").

### Risk 3: Fork and Branch Privilege Escalation

Static repository secrets are accessible to workflows triggered across branches. If a junior developer, collaborator, or contributor opens a pull request, an insecure pipeline configuration could allow unreviewed code or malicious fork PRs to access the production deployment credentials.

### Risk 4: Lack of Audit Provenance in CloudTrail

When static credentials are used, AWS CloudTrail logs only show that `ci-user` performed an action. You cannot easily determine:

- Which specific GitHub workflow run executed the change.
- Which commit SHA triggered the deployment.
- Who approved or merged the pull request.

---

## 2. The Architectural Solution: OpenID Connect (OIDC) Identity Federation

Instead of storing permanent AWS credentials inside GitHub, we establish a **cryptographic trust relationship** between GitHub Actions and AWS Security Token Service (STS).

```mermaid
sequenceDiagram
    autonumber
    participant GHA as GitHub Actions Runner
    participant GHToken as GitHub OIDC Token Issuer
    participant AWS_OIDC as AWS IAM OIDC Provider
    participant STS as AWS Security Token Service (STS)
    participant AWS_RES as AWS Cloud Resources

    GHA->>GHToken: 1. Request short-lived OIDC JSON Web Token (JWT)
    GHToken-->>GHA: 2. Mint signed JWT with repository & commit claims
    GHA->>STS: 3. Call AssumeRoleWithWebIdentity (presents JWT + target Role ARN)
    STS->>AWS_OIDC: 4. Verify cryptographic signature against GitHub's public keys
    STS->>STS: 5. Evaluate Trust Policy (aud, iss, and repo/branch sub claim)
    STS-->>GHA: 6. Issue temporary STS session credentials (expires in 1 hr)
    GHA->>AWS_RES: 7. Deploy infrastructure using temporary credentials
```

### Why AWS Rejects Forked or Unauthorized Repositories

AWS STS evaluates three critical claims before issuing temporary credentials:

1. **Issuer (`iss`)**: Must strictly match `https://token.actions.githubusercontent.com`.
2. **Audience (`aud`)**: Must strictly match `sts.amazonaws.com` (protects against token replay).
3. **Subject (`sub`)**: Contains the repository identifier and ref context, e.g.:
    ```text
    repo:mr-ffo2/cloud-platform-pipeline:ref:refs/heads/main
    ```

> **Why an attacker cannot exploit our pipeline from a fork**:  
> Even if an attacker forks the repository and executes an identical GitHub Actions workflow file, GitHub's OIDC issuer signs the token with their repository name as the subject:  
> `repo:attacker-account/cloud-platform-pipeline:ref:refs/heads/main`  
> When AWS STS evaluates the trust condition, the `sub` claim does not match our IAM trust policy (`repo:mr-ffo2/cloud-platform-pipeline:*`). AWS STS immediately denies the request.

---

## 3. Technology Trade-Off Matrix

| Evaluation Dimension         | Static IAM Access Keys (The Bad Way) | GitHub OIDC Federation (Production Standard) | HashiCorp Vault / External Broker     |
| :--------------------------- | :----------------------------------- | :------------------------------------------- | :------------------------------------ |
| **Credential Lifetime**      | Permanent (infinite until revoked)   | Ephemeral (15–60 minutes)                    | Dynamic (minutes to hours)            |
| **Secrets Stored in GitHub** | High (Access Key ID & Secret)        | **Zero secrets stored**                      | Requires initial Vault token/secret   |
| **Operational Overhead**     | High (manual 90-day rotation)        | **Zero (automatic rotation)**                | High (maintaining Vault cluster)      |
| **CloudTrail Auditability**  | Generic IAM user name                | Full workflow run ID & commit SHA            | Vault actor / engine token ID         |
| **Infrastructure Cost**      | \$0                                  | **\$0 (native AWS IAM / STS)**               | High (Vault infrastructure & license) |

---

## 4. Implementation Details

### Module Architecture

The implementation follows the modular platform pattern:

```text
infra/
├── config/
│   └── index.ts     --> Centralized environment & repository metadata
├── iam/
│   └── index.ts     --> OIDC Provider, Trust Policies, and Scoped Roles
├── outputs/
│   └── index.ts     --> Exported ARNs for CI/CD consumption
└── index.ts         --> Platform entry point and module orchestrator
```

### 1. Stack Configuration (`infra/config/index.ts`)

Centralizes repository identifiers so they are configurable per environment without code changes:

```typescript
export const githubOrg = config.get("githubOrg") || "mr-ffo2";
export const githubRepo = config.get("githubRepo") || "cloud-platform-pipeline";
export const githubRepoIdentifier = `${githubOrg}/${githubRepo}`;
```

### 2. IAM OIDC Provider (`infra/iam/index.ts`)

Registers GitHub's OIDC endpoint as a trusted identity provider in AWS IAM:

```typescript
export const githubOidcProvider = new aws.iam.OpenIdConnectProvider("github-oidc-provider", {
    url: "https://token.actions.githubusercontent.com",
    clientIdLists: ["sts.amazonaws.com"],
    thumbprintLists: [
        "6938fd4d98bab03faadb97b34396831e3780aea1",
        "1c5824a8527fc2017d29ab6b7b425b41097e73a7",
    ],
});
```

#### Deep Dive: What are Thumbprints and Why Are Two Configured?

When AWS STS connects to `https://token.actions.githubusercontent.com`, it initiates an encrypted **HTTPS / TLS** connection.

- **What is a Thumbprint?**: A thumbprint is the cryptographic **SHA-1 hash** of the Certificate Authority (CA) certificate that signs GitHub's TLS certificate. It acts as a digital wax seal: AWS verifies this hash against the configured thumbprints to ensure it is communicating with the authentic GitHub token server, preventing Man-in-the-Middle (MITM) attacks.
- **The January 2023 Outage Incident**: In production, certificates expire and rotate. In early 2023, GitHub rotated their TLS certificate intermediate CA. Organizations with only a single hardcoded thumbprint experienced widespread deployment failures across all CI/CD pipelines.
- **Why Two Thumbprints?**: To guarantee high availability and zero downtime during certificate rotations, GitHub officially recommends supplying both:
    1. `6938fd4d98bab03faadb97b34396831e3780aea1` (Intermediate CA)
    2. `1c5824a8527fc2017d29ab6b7b425b41097e73a7` (Root / Backup CA)
- **AWS API Requirement**: While modern AWS IAM has added automated root CA trust verification for GitHub behind the scenes, the AWS IAM API (and consequently Pulumi / Terraform) still mandates the `thumbprintLists` parameter upon resource creation. Providing both ensures resilience and strict API compliance.

### 3. Cryptographic Trust Policy (`infra/iam/index.ts`)

Scopes role assumption to our exact GitHub repository:

```typescript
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
                {
                    test: "StringEquals",
                    variable: "token.actions.githubusercontent.com:aud",
                    values: ["sts.amazonaws.com"],
                },
                {
                    test: "StringLike",
                    variable: "token.actions.githubusercontent.com:sub",
                    values: [`repo:${githubRepoIdentifier}:*`],
                },
            ],
        },
    ],
});
```

---

## 5. Security & Secrets Architecture: The AWS KMS Migration

### The Operational Problem: Passphrase Secrets Provider

Initially, the Pulumi `dev` stack utilized the default `passphrase` secrets provider. While adequate for local development, passphrases are an **anti-pattern in production environments**:

- If an engineer forgets or misplaces the passphrase, stack state decryption becomes impossible.
- Storing passphrases in CI/CD runner secrets (`PULUMI_CONFIG_PASSPHRASE`) reintroduces static secret management risks.
- Passphrases do not offer access attribution, automated rotation, or granular IAM revocation.

### The Architectural Solution: AWS Key Management Service (KMS)

To achieve enterprise compliance, we migrated the secrets provider to a dedicated AWS KMS Customer Managed Key (CMK):

- **URI**: `awskms://alias/cloud-platform-pipeline-kms?region=us-east-1`
- **Zero Secrets to Manage**: GitHub Actions and developers authenticate to the KMS key strictly via IAM permissions without needing any passwords.

### The "Chicken-and-Egg" Bootstrap Paradox

An architectural challenge arises when managing infrastructure state encryption:

> **The Paradox**: Pulumi cannot provision its own encryption key via `pulumi up` if the Pulumi engine requires that very key to decrypt stack configurations before running!

#### How We Solved It (Two-Step Bootstrap Pattern):

1. **Bootstrap Step (Out-of-Band via AWS CLI)**:
   We created the KMS key and alias first so Pulumi's CLI engine had an immediate cryptographic endpoint:
    ```bash
    aws kms create-key \
      --description "KMS CMK for cloud-platform-pipeline Pulumi encryption" \
      --region us-east-1 \
      --tags TagKey=Project,TagValue=cloud-platform-pipeline

    aws kms create-alias \
      --alias-name alias/cloud-platform-pipeline-kms \
      --target-key-id <key-id> \
      --region us-east-1

    aws kms enable-key-rotation \
      --key-id <key-id> \
      --region us-east-1
    ```
2. **Reconfiguration Step**:
   We updated `Pulumi.dev.yaml` to reference the new KMS provider and re-keyed the stack state without downtime.
3. **IaC Codification & Adoption (`infra/security/index.ts`)**:
   In production, infrastructure must never remain unmanaged or untracked. We codified the KMS key and alias in TypeScript using Pulumi's `import` resource option:
    ```typescript
    export const platformKmsKey = new aws.kms.Key(
        "platform-kms-key",
        {
            description: `KMS CMK for cloud-platform-pipeline platform encryption [${environment}]`,
            deletionWindowInDays: 30, // 30-day safety window prevents immediate accidental destruction
            enableKeyRotation: true, // Annual rotation satisfies CIS Benchmark 3.8
        },
        {
            import: "99ba56e5-304a-412e-8e67-46e44c32b4c8", // Adopts existing key into IaC
        },
    );
    ```

### Production Security Benefits:

- **Automatic Key Rotation**: The backing cryptographic key material rotates automatically every 365 days, meeting CIS AWS Foundations Benchmark 3.8, SOC 2, and PCI-DSS compliance.
- **30-Day Deletion Window**: AWS enforces a 7-to-30-day waiting period before a KMS key can be deleted. Setting this to 30 days provides a recovery window if destruction is requested accidentally.
- **Audit Logging via AWS CloudTrail**: Every single encryption and decryption operation creates an immutable CloudTrail record detailing the principal, timestamp, and context.

---

## 6. What We Learned & Key Takeaways

1. **Zero-Trust Identity**: Never store long-lived credentials when short-lived, identity-federated tokens can be cryptographically verified.
2. **Subject Scoping (`sub`)**: The subject claim prevents unauthorized accounts or forks from assuming your AWS roles.
3. **Audit Trail**: Every request made through OIDC and KMS is traceable in AWS CloudTrail to a specific GitHub repository, branch, commit, and actor.
4. **The Bootstrap Pattern**: Core management primitives (state buckets, encryption keys) often require a deliberate bootstrap phase before being adopted into declarative IaC.
5. **Least Privilege**: The deployment role is granted only permissions needed to manage specific S3 state and platform infrastructure, rather than unrestricted AdministratorAccess.
