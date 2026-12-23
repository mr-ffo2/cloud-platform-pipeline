# Phase 2: DevSecOps Supply Chain Pipeline (Gitleaks, Semgrep, Syft, Trivy, Cosign)

## 1. The Production Problem: Software Supply Chain Vulnerabilities

Modern cloud applications are rarely written from scratch. In enterprise systems, over **80% of code running in production originates from open-source dependencies and base container images**.

This makes the **software supply chain** the primary attack vector for sophisticated adversaries. Major historical incidents illustrate the severity of this threat:

### The Real-World Attack Vectors:

1. **The Log4Shell Crisis (Dec 2021)**: When CVE-2021-44228 hit, enterprises had thousands of container images running in AWS ECS and EKS. Because traditional container tags (`api:v1.2.0`) provide zero visibility into transitively nested libraries, organizations spent weeks manually hunting for vulnerable Java packages.
2. **The Codecov Supply Chain Breach (Apr 2021)**: Attackers modified a Bash uploader script inside a widely used CI tool, silently exfiltrating credentials, tokens, and keys from hundreds of customer CI/CD pipelines.
3. **Container Tampering & Shadow Images**: Without cryptographic verification, an attacker with registry write access or a compromised man-in-the-middle network can tamper with a container image before it is deployed to production compute clusters.

---

## 2. Input Governance vs. Output Provenance: CodeArtifact vs. SBOM

Engineers frequently confuse package management with supply chain provenance:

```text
         INPUT STAGE                             OUTPUT STAGE
┌──────────────────────────────┐        ┌──────────────────────────────┐
│       AWS CodeArtifact       │        │             SBOM             │
│   (Private Package Proxy)    │        │ (Software Bill of Materials) │
├──────────────────────────────┤        ├──────────────────────────────┤
│ Controls WHERE dependencies  │        │ Records WHAT actually ended  │
│ enter your build system.     │        │ up inside the final artifact.│
│                              │        │                              │
│ • Prevents dependency        │        │ • Like an FDA food ingredient│
│   confusion attacks.         │          label on a grocery box.      │
│ • Caches trusted versions    │        │ • Audits OS libs (openssl,   │
│   of npm/python packages.    │          glibc) + nested packages.    │
└──────────────────────────────┘        └──────────────────────────────┘
```

- **AWS CodeArtifact**: Acts as an **input gate**. It hosts internal packages, proxies public registries (npm, PyPI, Maven), and blocks unvetted external dependencies.
- **Software Bill of Materials (SBOM)**: Acts as an **output receipt**. Produced during the build process, it creates an immutable, machine-readable inventory (SPDX or CycloneDX) detailing every single binary, operating system library, and transitive dependency bundled into the container.

---

## 3. Technology Trade-Off Matrix: Why We Picked These Tools

| Category                   | Naive / Legacy Choice        | Our Production Tool | Why Our Choice is Superior in Production                                                                                                                                                                                           |
| :------------------------- | :--------------------------- | :------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Secret Scanning**        | Manual Git review or grep    | **Gitleaks**        | High-performance Go-based regex + Shannon entropy scanner. Runs locally and in CI to block commits with credentials before they hit Git history.                                                                                   |
| **SAST (Static Analysis)** | SonarQube Server             | **Semgrep**         | SonarQube requires hosting a dedicated JVM server, PostgreSQL database, and license overhead. Semgrep is blazingly fast, requires zero hosting infrastructure, runs natively in GitHub Actions, and supports custom rule creation. |
| **SBOM Generation**        | `npm list` / manual manifest | **Anchore Syft**    | Catalogs both language packages (npm, pip, go) AND underlying Linux operating system packages (Alpine apk, Debian dpkg) in standard CycloneDX/SPDX formats.                                                                        |
| **Vulnerability Scanning** | Basic Docker scan            | **Aqua Trivy**      | The industry gold-standard scanner. Comprehensive CVE database covering OS packages, application dependencies, and misconfigurations with customizable severity thresholds (`HIGH,CRITICAL`).                                      |
| **Artifact Signing**       | Traditional GPG Keys         | **Sigstore Cosign** | GPG keys introduce severe key-leakage and rotation risks. Cosign utilizes **keyless signing** anchored to GitHub Actions OIDC identity tokens, satisfying SLSA Level 3 supply chain compliance.                                    |

---

## 4. DevSecOps Pipeline Architecture

```mermaid
flowchart TD
    subgraph Developer["1. Developer Stage"]
        A["Git Commit & Push"] --> B["Gitleaks Secret Scan"]
    end

    subgraph CI_Quality["2. Quality & IaC Gates"]
        B --> C["TypeScript Static Typecheck (tsc)"]
        C --> D["Linting & Code Style (ESLint / Prettier)"]
        D --> E["Dependency Audit (npm audit)"]
    end

    subgraph DevSecOps["3. App Security & Supply Chain"]
        E --> F["SAST Scan (Semgrep)"]
        F --> G["Multi-Stage Docker Build"]
        G --> H["Generate SBOM (Syft SPDX & CycloneDX)"]
        H --> I["CVE Vulnerability Scan (Aqua Trivy)"]
        I --> J["Cryptographic Provenance Signing (Cosign)"]
    end

    I -- "Critical CVE Found" --> Fail["❌ Build Blocked"]
    J --> Success["✅ Trusted Artifact Ready for ECS Fargate"]
```

---

## 5. Microservice Hardening Architecture (`app/`)

The platform microservice in [`app/`](file:///home/folarin/cloud-platform-pipeline/app/) implements strict SRE and container security baselines:

### 1. Multi-Stage Dockerfile (`app/Dockerfile`)

Separates the **compilation environment** from the **runtime environment**:

- **Builder Stage**: Installs development tools and TypeScript compiler to generate `dist/`.
- **Runner Stage**: Uses minimal `node:22-alpine`, prunes all dev dependencies, and copies only runtime artifacts. This cuts image size by over 70% and strips build tools that attackers could leverage during a breakout.

### 2. Unprivileged Execution (`USER node`)

The container explicitly drops root privileges:

```dockerfile
RUN chown -R node:node /usr/src/app
USER node
```

If an application vulnerability is exploited, the attacker remains constrained to an unprivileged Linux user (UID 1000) without access to the host kernel or root namespaces.

### 3. Graceful Shutdown & Health Probes (`app/src/index.ts`)

- `/healthz`: Liveness probe for ECS task recovery.
- `/ready`: Readiness probe. Returns 503 upon receiving `SIGTERM` so the Application Load Balancer drains traffic before process shutdown.

---

## 6. What We Learned & Key Takeaways

1. **Shift-Left Security**: Catching vulnerabilities in CI costs 10x less than patching them in running production environments.
2. **Keyless Signing with Cosign**: Combining Sigstore Cosign with GitHub OIDC eliminates the risk of compromised signing keys.
3. **Machine-Readable SBOMs**: Producing SPDX/CycloneDX SBOMs enables instant blast-radius auditing during zero-day disclosure events.
4. **Defense-in-Depth**: Hardened containers (non-root, multi-stage, minimal OS) provide containment even if an application dependency has an unpatched flaw.
