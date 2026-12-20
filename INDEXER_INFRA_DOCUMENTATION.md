# D-Indexer Infrastructure Issues Documentation

This document provides comprehensive documentation for 4 critical infrastructure improvements for the Indexer-Backend project.

---

## Issue #409: Helm chart for API, indexer, migration job and dependencies

**Files:** `deploy/helm/` (new directory)  
**Status:** ❌ No Kubernetes deployment assets  
**Priority:** High (DevOps)  
**Related Issue:** https://github.com/oyebiyipelumi-lang/Indexer-Backend/issues/409

### Problem Summary
Deployment assets are limited to `docker-compose` and documentation. Kubernetes users must hand-write manifests, leading to repeated mistakes:
- Multiple indexer replicas (violates singleton constraint)
- Migrations racing with pods
- Missing probes causing cascading failures
- Inconsistent and unsafe deployments

### Impact
- Difficult Kubernetes adoption
- Production incidents from misconfiguration
- No standardized deployment pattern
- Each team reinvents deployment manifests
- Higher operational burden

### Proposed Solution

Create a production-ready Helm chart: `deploy/helm/folder-indexer`

#### Chart Structure

```
deploy/helm/folder-indexer/
├── Chart.yaml
├── values.yaml
├── values-production.yaml
├── templates/
│   ├── _helpers.tpl
│   ├── api/
│   │   ├── deployment.yaml
│   │   ├── service.yaml
│   │   ├── hpa.yaml
│   │   ├── pdb.yaml
│   │   └── servicemonitor.yaml
│   ├── indexer/
│   │   ├── deployment.yaml
│   │   └── servicemonitor.yaml
│   ├── migration-job.yaml
│   ├── configmap.yaml
│   ├── secret.yaml
│   └── networkpolicy.yaml
├── tests/
│   └── test-connection.yaml
└── README.md
```

#### Key Components

**1. API Deployment with HPA and PDB**

```yaml
# templates/api/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "folder-indexer.fullname" . }}-api
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
    app.kubernetes.io/component: api
spec:
  replicas: {{ .Values.api.replicaCount }}
  selector:
    matchLabels:
      {{- include "folder-indexer.selectorLabels" . | nindent 6 }}
      app.kubernetes.io/component: api
  template:
    metadata:
      annotations:
        checksum/config: {{ include (print $.Template.BasePath "/configmap.yaml") . | sha256sum }}
        checksum/secret: {{ include (print $.Template.BasePath "/secret.yaml") . | sha256sum }}
      labels:
        {{- include "folder-indexer.selectorLabels" . | nindent 8 }}
        app.kubernetes.io/component: api
    spec:
      serviceAccountName: {{ include "folder-indexer.serviceAccountName" . }}
      securityContext:
        {{- toYaml .Values.api.podSecurityContext | nindent 8 }}
      containers:
      - name: api
        image: "{{ .Values.api.image.repository }}:{{ .Values.api.image.tag | default .Chart.AppVersion }}"
        imagePullPolicy: {{ .Values.api.image.pullPolicy }}
        ports:
        - name: http
          containerPort: {{ .Values.api.service.port }}
          protocol: TCP
        env:
        - name: NODE_ENV
          value: production
        - name: PORT
          value: "{{ .Values.api.service.port }}"
        - name: DATABASE_URL_FILE
          value: /secrets/database-url
        - name: KUBO_MULTIADDR_FILE
          value: /config/kubo-multiaddr
        envFrom:
        - configMapRef:
            name: {{ include "folder-indexer.fullname" . }}-config
        volumeMounts:
        - name: secrets
          mountPath: /secrets
          readOnly: true
        - name: config
          mountPath: /config
          readOnly: true
        livenessProbe:
          httpGet:
            path: /health/live
            port: http
          initialDelaySeconds: 30
          periodSeconds: 10
          timeoutSeconds: 5
          failureThreshold: 3
        readinessProbe:
          httpGet:
            path: /health/ready
            port: http
          initialDelaySeconds: 5
          periodSeconds: 5
          timeoutSeconds: 3
          failureThreshold: 2
        resources:
          {{- toYaml .Values.api.resources | nindent 12 }}
        securityContext:
          {{- toYaml .Values.api.securityContext | nindent 12 }}
      volumes:
      - name: secrets
        secret:
          secretName: {{ include "folder-indexer.fullname" . }}-secrets
      - name: config
        configMap:
          name: {{ include "folder-indexer.fullname" . }}-config
```

```yaml
# templates/api/hpa.yaml
{{- if .Values.api.autoscaling.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "folder-indexer.fullname" . }}-api
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "folder-indexer.fullname" . }}-api
  minReplicas: {{ .Values.api.autoscaling.minReplicas }}
  maxReplicas: {{ .Values.api.autoscaling.maxReplicas }}
  metrics:
  {{- if .Values.api.autoscaling.targetCPUUtilizationPercentage }}
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: {{ .Values.api.autoscaling.targetCPUUtilizationPercentage }}
  {{- end }}
  {{- if .Values.api.autoscaling.targetMemoryUtilizationPercentage }}
  - type: Resource
    resource:
      name: memory
      target:
        type: Utilization
        averageUtilization: {{ .Values.api.autoscaling.targetMemoryUtilizationPercentage }}
  {{- end }}
{{- end }}
```

```yaml
# templates/api/pdb.yaml
{{- if .Values.api.podDisruptionBudget.enabled }}
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ include "folder-indexer.fullname" . }}-api
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
spec:
  {{- if .Values.api.podDisruptionBudget.minAvailable }}
  minAvailable: {{ .Values.api.podDisruptionBudget.minAvailable }}
  {{- end }}
  {{- if .Values.api.podDisruptionBudget.maxUnavailable }}
  maxUnavailable: {{ .Values.api.podDisruptionBudget.maxUnavailable }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "folder-indexer.selectorLabels" . | nindent 6 }}
      app.kubernetes.io/component: api
{{- end }}
```

**2. Indexer as Single-Replica Deployment with Recreate Strategy**

```yaml
# templates/indexer/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "folder-indexer.fullname" . }}-indexer
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
    app.kubernetes.io/component: indexer
spec:
  # CRITICAL: Indexer must be singleton
  replicas: 1
  # CRITICAL: Recreate strategy ensures no overlap
  strategy:
    type: Recreate
  selector:
    matchLabels:
      {{- include "folder-indexer.selectorLabels" . | nindent 6 }}
      app.kubernetes.io/component: indexer
  template:
    metadata:
      annotations:
        checksum/config: {{ include (print $.Template.BasePath "/configmap.yaml") . | sha256sum }}
        checksum/secret: {{ include (print $.Template.BasePath "/secret.yaml") . | sha256sum }}
      labels:
        {{- include "folder-indexer.selectorLabels" . | nindent 8 }}
        app.kubernetes.io/component: indexer
    spec:
      serviceAccountName: {{ include "folder-indexer.serviceAccountName" . }}
      securityContext:
        {{- toYaml .Values.indexer.podSecurityContext | nindent 8 }}
      containers:
      - name: indexer
        image: "{{ .Values.indexer.image.repository }}:{{ .Values.indexer.image.tag | default .Chart.AppVersion }}"
        imagePullPolicy: {{ .Values.indexer.image.pullPolicy }}
        command: ["node", "dist/indexer/main.js"]
        env:
        - name: NODE_ENV
          value: production
        - name: DATABASE_URL_FILE
          value: /secrets/database-url
        - name: KUBO_MULTIADDR_FILE
          value: /config/kubo-multiaddr
        - name: RPC_URL_FILE
          value: /secrets/rpc-url
        envFrom:
        - configMapRef:
            name: {{ include "folder-indexer.fullname" . }}-config
        volumeMounts:
        - name: secrets
          mountPath: /secrets
          readOnly: true
        - name: config
          mountPath: /config
          readOnly: true
        - name: upload-spool
          mountPath: /tmp/upload-spool
        livenessProbe:
          httpGet:
            path: /health/live
            port: 3000
          initialDelaySeconds: 60
          periodSeconds: 30
          timeoutSeconds: 10
          failureThreshold: 3
        readinessProbe:
          httpGet:
            path: /health/ready
            port: 3000
          initialDelaySeconds: 30
          periodSeconds: 10
          timeoutSeconds: 5
          failureThreshold: 2
        resources:
          {{- toYaml .Values.indexer.resources | nindent 12 }}
        securityContext:
          {{- toYaml .Values.indexer.securityContext | nindent 12 }}
      volumes:
      - name: secrets
        secret:
          secretName: {{ include "folder-indexer.fullname" . }}-secrets
      - name: config
        configMap:
          name: {{ include "folder-indexer.fullname" . }}-config
      - name: upload-spool
        emptyDir: {}
```

**3. Pre-Upgrade Migration Job Hook**

```yaml
# templates/migration-job.yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ include "folder-indexer.fullname" . }}-migration-{{ .Release.Revision }}
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
    app.kubernetes.io/component: migration
  annotations:
    "helm.sh/hook": pre-upgrade,pre-install
    "helm.sh/hook-weight": "-5"
    "helm.sh/hook-delete-policy": before-hook-creation
spec:
  ttlSecondsAfterFinished: 86400  # Keep for 24h for debugging
  backoffLimit: 3
  template:
    metadata:
      labels:
        {{- include "folder-indexer.selectorLabels" . | nindent 8 }}
        app.kubernetes.io/component: migration
    spec:
      restartPolicy: OnFailure
      serviceAccountName: {{ include "folder-indexer.serviceAccountName" . }}
      securityContext:
        {{- toYaml .Values.migration.podSecurityContext | nindent 8 }}
      containers:
      - name: migration
        image: "{{ .Values.indexer.image.repository }}:{{ .Values.indexer.image.tag | default .Chart.AppVersion }}"
        imagePullPolicy: {{ .Values.indexer.image.pullPolicy }}
        command: ["npm", "run", "migrate"]
        env:
        - name: NODE_ENV
          value: production
        - name: DATABASE_URL_FILE
          value: /secrets/database-url
        volumeMounts:
        - name: secrets
          mountPath: /secrets
          readOnly: true
        resources:
          {{- toYaml .Values.migration.resources | nindent 12 }}
        securityContext:
          {{- toYaml .Values.migration.securityContext | nindent 12 }}
      volumes:
      - name: secrets
        secret:
          secretName: {{ include "folder-indexer.fullname" . }}-secrets
```

**4. NetworkPolicies**

```yaml
# templates/networkpolicy.yaml
{{- if .Values.networkPolicy.enabled }}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ include "folder-indexer.fullname" . }}-api
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "folder-indexer.selectorLabels" . | nindent 6 }}
      app.kubernetes.io/component: api
  policyTypes:
  - Ingress
  - Egress
  ingress:
  - from:
    - podSelector: {}
    ports:
    - protocol: TCP
      port: {{ .Values.api.service.port }}
  egress:
  # Allow DNS
  - to:
    - namespaceSelector:
        matchLabels:
          name: kube-system
    ports:
    - protocol: UDP
      port: 53
  # Allow PostgreSQL
  - to:
    - podSelector:
        matchLabels:
          app: postgresql
    ports:
    - protocol: TCP
      port: 5432
  # Allow Kubo/IPFS
  - to:
    - podSelector:
        matchLabels:
          app: kubo
    ports:
    - protocol: TCP
      port: 5001
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ include "folder-indexer.fullname" . }}-indexer
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "folder-indexer.selectorLabels" . | nindent 6 }}
      app.kubernetes.io/component: indexer
  policyTypes:
  - Egress
  egress:
  # DNS
  - to:
    - namespaceSelector:
        matchLabels:
          name: kube-system
    ports:
    - protocol: UDP
      port: 53
  # PostgreSQL
  - to:
    - podSelector:
        matchLabels:
          app: postgresql
    ports:
    - protocol: TCP
      port: 5432
  # Kubo
  - to:
    - podSelector:
        matchLabels:
          app: kubo
    ports:
    - protocol: TCP
      port: 5001
  # RPC endpoint (external)
  - to:
    - namespaceSelector: {}
    ports:
    - protocol: TCP
      port: 443
{{- end }}
```

**5. ServiceMonitor for Prometheus**

```yaml
# templates/api/servicemonitor.yaml
{{- if .Values.metrics.enabled }}
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: {{ include "folder-indexer.fullname" . }}-api
  labels:
    {{- include "folder-indexer.labels" . | nindent 4 }}
spec:
  selector:
    matchLabels:
      {{- include "folder-indexer.selectorLabels" . | nindent 6 }}
      app.kubernetes.io/component: api
  endpoints:
  - port: http
    path: /metrics
    interval: 30s
    scrapeTimeout: 10s
{{- end }}
```

#### values.yaml

```yaml
# values.yaml
nameOverride: ""
fullnameOverride: ""

api:
  replicaCount: 2
  
  image:
    repository: ghcr.io/d-indexer/indexer-backend
    pullPolicy: IfNotPresent
    tag: ""  # Defaults to chart appVersion
  
  service:
    type: ClusterIP
    port: 3000
  
  resources:
    requests:
      cpu: 100m
      memory: 256Mi
    limits:
      cpu: 1000m
      memory: 1Gi
  
  autoscaling:
    enabled: true
    minReplicas: 2
    maxReplicas: 10
    targetCPUUtilizationPercentage: 70
    targetMemoryUtilizationPercentage: 80
  
  podDisruptionBudget:
    enabled: true
    minAvailable: 1
  
  securityContext:
    runAsNonRoot: true
    runAsUser: 65532
    readOnlyRootFilesystem: true
    allowPrivilegeEscalation: false
    capabilities:
      drop:
      - ALL
  
  podSecurityContext:
    fsGroup: 65532
    seccompProfile:
      type: RuntimeDefault

indexer:
  image:
    repository: ghcr.io/d-indexer/indexer-backend
    pullPolicy: IfNotPresent
    tag: ""
  
  resources:
    requests:
      cpu: 500m
      memory: 1Gi
    limits:
      cpu: 2000m
      memory: 4Gi
  
  securityContext:
    runAsNonRoot: true
    runAsUser: 65532
    readOnlyRootFilesystem: true
    allowPrivilegeEscalation: false
    capabilities:
      drop:
      - ALL
  
  podSecurityContext:
    fsGroup: 65532
    seccompProfile:
      type: RuntimeDefault

migration:
  resources:
    requests:
      cpu: 100m
      memory: 256Mi
    limits:
      cpu: 500m
      memory: 512Mi
  
  securityContext:
    runAsNonRoot: true
    runAsUser: 65532
    readOnlyRootFilesystem: true
    allowPrivilegeEscalation: false
    capabilities:
      drop:
      - ALL
  
  podSecurityContext:
    fsGroup: 65532

config:
  LOG_LEVEL: info
  METRICS_ENABLED: "true"

secrets:
  DATABASE_URL: ""  # Set via --set or values override
  RPC_URL: ""

networkPolicy:
  enabled: true

metrics:
  enabled: true

serviceAccount:
  create: true
  annotations: {}
  name: ""
```

#### CI Testing

```yaml
# .github/workflows/helm-test.yml
name: Helm Chart Test

on: [push, pull_request]

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
    
    - name: Set up Helm
      uses: azure/setup-helm@v3
      with:
        version: v3.13.0
    
    - name: Helm lint
      run: helm lint deploy/helm/folder-indexer
    
    - name: Install kubeconform
      run: |
        curl -sSL https://github.com/yannh/kubeconform/releases/latest/download/kubeconform-linux-amd64.tar.gz | tar xz
        sudo mv kubeconform /usr/local/bin/
    
    - name: Validate manifests
      run: |
        helm template test deploy/helm/folder-indexer | kubeconform -strict -summary
  
  install-test:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
    
    - name: Create kind cluster
      uses: helm/kind-action@v1.8.0
    
    - name: Install chart
      run: |
        helm install test deploy/helm/folder-indexer \
          --set secrets.DATABASE_URL="postgresql://test" \
          --set secrets.RPC_URL="https://test.rpc" \
          --wait --timeout=5m
    
    - name: Verify deployment
      run: |
        kubectl get pods
        kubectl wait --for=condition=ready pod -l app.kubernetes.io/component=api --timeout=60s
```

### Out of Scope
- Creating hosted chart repository (can be added later)
- CRD management (not needed for this application)
- Multi-cluster federation

### Acceptance Criteria
- [ ] Helm chart validates with `helm lint`
- [ ] Manifests validate with `kubeconform`
- [ ] Chart installs successfully in kind cluster
- [ ] API has HPA and PDB configured
- [ ] Indexer has exactly 1 replica with Recreate strategy
- [ ] Migration runs as pre-upgrade hook
- [ ] NetworkPolicies restrict traffic appropriately
- [ ] ServiceMonitor exposes metrics to Prometheus
- [ ] `values.yaml` is well-documented
- [ ] `README.md` explains deployment process

---

## Issue #410: Multi-architecture container images

**Files:** `deploy/Dockerfile`, `.github/workflows/build.yml`  
**Status:** ❌ Single architecture only  
**Priority:** Medium (Developer Experience)  
**Related Issue:** https://github.com/oyebiyipelumi-lang/Indexer-Backend/issues/410

### Problem Summary
Images are built for CI runner's architecture only (typically `linux/amd64`). ARM-based hosts run under emulation or can't run at all:
- AWS Graviton instances (cost-effective)
- Apple Silicon dev machines (M1/M2/M3)
- Raspberry Pi nodes (edge/IoT)
- `sharp`'s native binaries complicate cross-platform builds

### Impact
- Cannot leverage cost-effective ARM instances
- Poor developer experience on M1/M2/M3 Macs
- Emulation performance penalty
- Limits deployment flexibility

### Proposed Solution

#### 1. Multi-arch Dockerfile with buildx

```dockerfile
# deploy/Dockerfile
# syntax=docker/dockerfile:1.4

ARG NODE_VERSION=22
ARG DEBIAN_VERSION=bookworm

# Build stage
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-${DEBIAN_VERSION}-slim AS builder

ARG TARGETPLATFORM
ARG BUILDPLATFORM
RUN echo "Building on $BUILDPLATFORM for $TARGETPLATFORM"

WORKDIR /app

# Install build dependencies
RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Copy package files
COPY package*.json ./
COPY tsconfig.json ./

# Install dependencies for target platform
# CRITICAL: Run npm ci natively for each platform, don't copy node_modules
RUN --mount=type=cache,target=/root/.npm \
    npm ci --include=dev

# Copy source
COPY src ./src

# Build
RUN npm run build

# Production dependencies install
# CRITICAL: Install prod dependencies for target arch
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev

# Runtime stage - Distroless
FROM gcr.io/distroless/nodejs${NODE_VERSION}-debian12:nonroot

WORKDIR /app

# Copy built application and dependencies from builder
COPY --from=builder --chown=nonroot:nonroot /app/dist ./dist
COPY --from=builder --chown=nonroot:nonroot /app/node_modules ./node_modules
COPY --from=builder --chown=nonroot:nonroot /app/package.json ./

# OCI labels
ARG VERSION=dev
ARG COMMIT_SHA=unknown
ARG BUILD_DATE

LABEL org.opencontainers.image.title="D-Indexer Backend"
LABEL org.opencontainers.image.description="Folder indexer for IPFS/Stellar"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.revision="${COMMIT_SHA}"
LABEL org.opencontainers.image.created="${BUILD_DATE}"
LABEL org.opencontainers.image.source="https://github.com/D-Indexer/Indexer-Backend"
LABEL org.opencontainers.image.vendor="D-Indexer"

USER nonroot

CMD ["dist/api/main.js"]
```

#### 2. GitHub Actions build workflow

```yaml
# .github/workflows/build.yml
name: Build and Push Multi-Arch Image

on:
  push:
    branches: [main]
    tags: ['v*']
  pull_request:
    branches: [main]

env:
  REGISTRY: ghcr.io
  IMAGE_NAME: ${{ github.repository }}

jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    
    steps:
    - uses: actions/checkout@v4
    
    - name: Set up QEMU
      uses: docker/setup-qemu-action@v3
    
    - name: Set up Docker Buildx
      uses: docker/setup-buildx-action@v3
      with:
        driver-opts: |
          network=host
    
    - name: Log in to registry
      if: github.event_name != 'pull_request'
      uses: docker/login-action@v3
      with:
        registry: ${{ env.REGISTRY }}
        username: ${{ github.actor }}
        password: ${{ secrets.GITHUB_TOKEN }}
    
    - name: Extract metadata
      id: meta
      uses: docker/metadata-action@v5
      with:
        images: ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}
        tags: |
          type=ref,event=branch
          type=ref,event=pr
          type=semver,pattern={{version}}
          type=semver,pattern={{major}}.{{minor}}
          type=semver,pattern={{major}}
          type=sha,prefix=sha-,format=short
          type=raw,value=latest,enable={{is_default_branch}}
    
    - name: Build and push
      uses: docker/build-push-action@v5
      with:
        context: .
        file: deploy/Dockerfile
        platforms: linux/amd64,linux/arm64
        push: ${{ github.event_name != 'pull_request' }}
        tags: ${{ steps.meta.outputs.tags }}
        labels: ${{ steps.meta.outputs.labels }}
        cache-from: type=gha
        cache-to: type=gha,mode=max
        build-args: |
          VERSION=${{ steps.meta.outputs.version }}
          COMMIT_SHA=${{ github.sha }}
          BUILD_DATE=${{ fromJSON(steps.meta.outputs.json).labels['org.opencontainers.image.created'] }}
    
    - name: Inspect image
      if: github.event_name != 'pull_request'
      run: |
        docker buildx imagetools inspect ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:${{ steps.meta.outputs.version }}
```

#### 3. Verify sharp works on both platforms

```javascript
// scripts/verify-sharp.js
const sharp = require('sharp');

async function verifySharp() {
  console.log('Verifying sharp installation...');
  console.log('Platform:', process.platform);
  console.log('Arch:', process.arch);
  console.log('Sharp version:', sharp.versions);

  try {
    // Test basic operation
    const buffer = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 4,
        background: { r: 255, g: 0, b: 0, alpha: 1 }
      }
    })
    .png()
    .toBuffer();

    console.log('✓ Sharp is working correctly');
    console.log('Generated test image:', buffer.length, 'bytes');
    process.exit(0);
  } catch (error) {
    console.error('✗ Sharp verification failed:', error.message);
    process.exit(1);
  }
}

verifySharp();
```

Add to Dockerfile:
```dockerfile
# After npm ci, verify sharp works
RUN node -e "require('sharp'); console.log('sharp OK')" || \
    (echo "sharp installation failed for $(uname -m)" && exit 1)
```

#### 4. Tag strategy

Images will be tagged as:
- `sha-<short>` - Every commit
- `v1.2.3` - Semantic version tags
- `v1.2`, `v1` - Major/minor tags
- `latest` - Latest from main branch
- `pr-123` - Pull request builds

### Out of Scope
- Native ARM CI runners (would speed up builds but not required)
- Support for other architectures (riscv64, s390x, etc.)
- Separate images per architecture (we use multi-arch manifests)

### Acceptance Criteria
- [ ] Image builds for `linux/amd64` and `linux/arm64`
- [ ] `sharp` works correctly on both platforms
- [ ] Build cache speeds up subsequent builds
- [ ] Images tagged with SHA, semver, and latest
- [ ] OCI labels include version, commit, build date
- [ ] Multi-arch manifest created automatically
- [ ] Image size reasonable (<500MB compressed)
- [ ] CI builds complete in <15 minutes

---

## Issue #411: Distroless, read-only-root runtime image

**Files:** `deploy/Dockerfile`, `deploy/k8s/deployment.yaml`  
**Status:** ❌ Large attack surface  
**Priority:** High (Security)  
**Related Issue:** https://github.com/oyebiyipelumi-lang/Indexer-Backend/issues/411

### Problem Summary
Runtime image uses `node:22-bookworm-slim` which includes:
- Shell (sh, bash)
- Package manager (apt)
- Other tools not needed at runtime
- Larger attack surface
- More CVE noise in security scans

### Security Impact
- Larger attack surface for exploits
- Shell available for post-compromise lateral movement
- More packages = more CVEs to track
- Doesn't follow least-privilege principle

### Proposed Solution

#### 1. Distroless runtime image

Already shown in Issue #410's Dockerfile:
```dockerfile
FROM gcr.io/distroless/nodejs22-debian12:nonroot
```

Benefits:
- No shell (`/bin/sh` doesn't exist)
- No package manager
- Only Node.js runtime and glibc
- 50-80% smaller image
- Significantly fewer CVEs

#### 2. Read-only root filesystem

```yaml
# deploy/k8s/deployment.yaml or Helm templates
spec:
  containers:
  - name: indexer
    securityContext:
      readOnlyRootFilesystem: true
      runAsNonRoot: true
      runAsUser: 65532
      allowPrivilegeEscalation: false
      capabilities:
        drop:
        - ALL
    volumeMounts:
    # Only writable paths
    - name: upload-spool
      mountPath: /tmp/upload-spool
    - name: resumable-uploads
      mountPath: /app/resumable-uploads
  volumes:
  - name: upload-spool
    emptyDir:
      sizeLimit: 1Gi
  - name: resumable-uploads
    emptyDir:
      sizeLimit: 10Gi
```

#### 3. Exec-form healthcheck

Since there's no shell, use exec form:

```dockerfile
# No HEALTHCHECK in Dockerfile (can't use shell form)
# Use Kubernetes probes instead
```

```yaml
# Kubernetes handles health checks
livenessProbe:
  httpGet:
    path: /health/live
    port: 3000
readinessProbe:
  httpGet:
    path: /health/ready
    port: 3000
```

#### 4. Trivy security scanning in CI

```yaml
# .github/workflows/security-scan.yml
name: Security Scan

on:
  push:
    branches: [main]
  pull_request:
  schedule:
    - cron: '0 0 * * *'  # Daily

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
    
    - name: Build image
      run: |
        docker build -t test-image:latest -f deploy/Dockerfile .
    
    - name: Run Trivy vulnerability scanner
      uses: aquasecurity/trivy-action@master
      with:
        image-ref: 'test-image:latest'
        format: 'sarif'
        output: 'trivy-results.sarif'
        severity: 'CRITICAL,HIGH'
        exit-code: '1'  # Fail build on CRITICAL/HIGH
    
    - name: Upload Trivy results to GitHub Security
      uses: github/codeql-action/upload-sarif@v3
      if: always()
      with:
        sarif_file: 'trivy-results.sarif'
    
    - name: Generate Trivy report
      uses: aquasecurity/trivy-action@master
      with:
        image-ref: 'test-image:latest'
        format: 'table'
        severity: 'CRITICAL,HIGH,MEDIUM,LOW'
```

#### 5. Verify sharp's libvips dependencies

```bash
# Test that sharp works in distroless
docker run --rm test-image:latest node -e "
  const sharp = require('sharp');
  sharp({
    create: { width: 100, height: 100, channels: 4, background: '#ff0000' }
  })
  .png()
  .toBuffer()
  .then(() => console.log('sharp OK'))
  .catch(err => { console.error('sharp FAIL:', err); process.exit(1); });
"
```

If libvips is missing, you may need:
```dockerfile
# If distroless is missing libvips, copy from builder
FROM builder AS sharp-libs
RUN ldd /app/node_modules/sharp/build/Release/sharp-linux-x64.node | \
    grep "=> /" | \
    awk '{print $3}' | \
    xargs -I '{}' cp -v '{}' /sharp-libs/

FROM gcr.io/distroless/nodejs22-debian12:nonroot
COPY --from=sharp-libs /sharp-libs/* /lib/x86_64-linux-gnu/
```

However, `gcr.io/distroless/nodejs*-debian12` typically includes glibc and common libs, so this may not be needed.

#### 6. Update documentation

```markdown
# deploy/README.md

## Security Hardening

The runtime image uses Google's Distroless base image with:
- No shell or package manager
- Read-only root filesystem
- Non-root user (UID 65532)
- Dropped capabilities

### Writable Paths

Only two paths are writable via tmpfs mounts:
- `/tmp/upload-spool` - Temporary upload staging (1GB limit)
- `/app/resumable-uploads` - Resumable upload tracking (10GB limit)

### Debugging

Since there's no shell, debugging requires:
```bash
# Exec into ephemeral debug container
kubectl debug -it pod-name --image=busybox --target=indexer

# Or copy files out
kubectl cp pod-name:/app/logs/app.log ./app.log
```
```

### Out of Scope
- Using Alpine-based Node images (distroless is more secure)
- Building a custom minimal image from scratch
- Supporting Windows containers

### Acceptance Criteria
- [ ] Runtime uses `gcr.io/distroless/nodejs22-debian12:nonroot`
- [ ] `readOnlyRootFilesystem: true` in securityContext
- [ ] Only necessary paths mounted as writable tmpfs
- [ ] No shell available in runtime image
- [ ] `sharp` and other native deps work correctly
- [ ] Trivy scan passes with CRITICAL/HIGH threshold
- [ ] Trivy results uploaded to GitHub Security tab
- [ ] Image size reduced by 50%+ vs slim image
- [ ] Documentation explains debugging without shell

---

## Issue #412: Zero-downtime indexer handover during deploys

**Files:** `src/indexer/main.ts`, `src/indexer/lock.ts`, `deploy/k8s/deployment.yaml`  
**Status:** ❌ Indexing pauses on every deploy  
**Priority:** High (SLO Impact)  
**Related Issue:** https://github.com/oyebiyipelumi-lang/Indexer-Backend/issues/412

### Problem Summary
The indexer is a singleton guarded by PostgreSQL advisory lock. During deploys:
1. Old pod receives SIGTERM
2. Old pod stops, releases lock
3. New pod starts, runs migrations, acquires lock
4. **Gap: No indexing during migration + startup**

This pause shows up as freshness SLO burn.

### Impact
- Indexing pauses on every deploy (5-30 seconds typical)
- Longer pauses during heavy migrations
- SLO degradation
- Delayed data freshness
- User-visible impact

### Proposed Solution

Implement **warm standby with graceful handover**:

#### 1. Warm standby mode

```typescript
// src/indexer/lock.ts
import { Client } from 'pg';
import { logger } from '../logger';

export class IndexerLock {
  private client: Client;
  private lockId: number = 12345; // Consistent lock ID
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private isActive: boolean = false;
  private isStandby: boolean = false;

  constructor(databaseUrl: string) {
    this.client = new Client({ connectionString: databaseUrl });
  }

  async connect(): Promise<void> {
    await this.client.connect();
    logger.info('Connected to database for advisory lock');
  }

  /**
   * Acquire lock with optional blocking wait (for standby mode)
   */
  async acquire(options: { blocking?: boolean } = {}): Promise<boolean> {
    const { blocking = false } = options;

    if (blocking) {
      logger.info('Waiting for advisory lock (standby mode)...');
      // Blocking call - waits until lock is available
      await this.client.query('SELECT pg_advisory_lock($1)', [this.lockId]);
      this.isActive = true;
      this.isStandby = false;
      logger.info('Advisory lock acquired - now ACTIVE');
      this.startHeartbeat();
      return true;
    } else {
      // Non-blocking try
      const result = await this.client.query(
        'SELECT pg_try_advisory_lock($1) as acquired',
        [this.lockId]
      );
      
      this.isActive = result.rows[0].acquired;
      
      if (this.isActive) {
        logger.info('Advisory lock acquired - now ACTIVE');
        this.startHeartbeat();
      } else {
        logger.info('Advisory lock not available - entering STANDBY');
        this.isStandby = true;
      }
      
      return this.isActive;
    }
  }

  async release(): Promise<void> {
    if (!this.isActive) {
      logger.warn('Attempted to release lock when not active');
      return;
    }

    this.stopHeartbeat();
    
    await this.client.query('SELECT pg_advisory_unlock($1)', [this.lockId]);
    this.isActive = false;
    
    logger.info('Advisory lock released');
  }

  private startHeartbeat(): void {
    // Heartbeat to detect if we still hold the lock
    this.heartbeatInterval = setInterval(async () => {
      try {
        // Check connection is alive
        await this.client.query('SELECT 1');
      } catch (error) {
        logger.error('Lock heartbeat failed - connection lost', { error });
        this.isActive = false;
        this.stopHeartbeat();
        process.exit(1); // Restart pod
      }
    }, 10000); // Every 10 seconds
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  getStatus(): { active: boolean; standby: boolean } {
    return {
      active: this.isActive,
      standby: this.isStandby,
    };
  }

  async disconnect(): Promise<void> {
    this.stopHeartbeat();
    
    if (this.isActive) {
      await this.release();
    }
    
    await this.client.end();
  }
}
```

#### 2. Indexer with warm standby support

```typescript
// src/indexer/main.ts
import { IndexerLock } from './lock';
import { logger } from '../logger';
import { runMigrations } from '../db/migrate';
import { IndexerService } from './service';

class IndexerMain {
  private lock: IndexerLock;
  private service: IndexerService;
  private shuttingDown: boolean = false;

  async start(): Promise<void> {
    logger.info('Indexer starting...');

    // Step 1: Run migrations (safe even if another instance is running)
    logger.info('Running database migrations...');
    await runMigrations();
    logger.info('Migrations complete');

    // Step 2: Initialize service (connect to RPC, test connection)
    logger.info('Initializing indexer service...');
    this.service = new IndexerService();
    await this.service.initialize();
    logger.info('Service initialized');

    // Step 3: Try to acquire lock (non-blocking first attempt)
    this.lock = new IndexerLock(process.env.DATABASE_URL!);
    await this.lock.connect();

    const acquired = await this.lock.acquire({ blocking: false });

    if (acquired) {
      // We got the lock immediately - start indexing
      logger.info('Lock acquired - starting active indexing');
      await this.runActiveIndexing();
    } else {
      // Another instance is active - enter standby mode
      logger.info('Entering warm standby mode - waiting for lock...');
      await this.runStandbyMode();
    }
  }

  private async runStandbyMode(): Promise<void> {
    // Wait for lock with blocking call (another instance must release it)
    // This call blocks until SIGTERM triggers the other instance to release
    await this.lock.acquire({ blocking: true });

    // Lock acquired! Transition to active
    logger.info('Standby → Active transition complete');
    await this.runActiveIndexing();
  }

  private async runActiveIndexing(): Promise<void> {
    // Start indexing loop
    logger.info('Starting indexing loop');
    
    while (!this.shuttingDown) {
      try {
        await this.service.indexNextPage();
      } catch (error) {
        logger.error('Indexing error', { error });
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    }

    logger.info('Indexing loop stopped');
  }

  async shutdown(): Promise<void> {
    logger.info('Shutdown initiated');
    this.shuttingDown = true;

    // Give current page time to finish (graceful)
    logger.info('Waiting for current page to complete...');
    await this.service.waitForCurrentPage();
    
    // Release lock so standby can take over immediately
    logger.info('Releasing advisory lock...');
    await this.lock.release();

    // Clean up
    await this.service.cleanup();
    await this.lock.disconnect();

    logger.info('Shutdown complete');
  }
}

// Main entry point
const indexer = new IndexerMain();

// Graceful shutdown handlers
process.on('SIGTERM', async () => {
  logger.info('SIGTERM received');
  await indexer.shutdown();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('SIGINT received');
  await indexer.shutdown();
  process.exit(0);
});

// Start
indexer.start().catch(error => {
  logger.error('Fatal error', { error });
  process.exit(1);
});
```

#### 3. Health endpoints reflecting active/standby status

```typescript
// src/health/index.ts
import { IndexerLock } from '../indexer/lock';

export function setupHealthEndpoints(app, lock: IndexerLock) {
  // Liveness: Always healthy if process is running
  app.get('/health/live', (req, res) => {
    res.json({ status: 'ok' });
  });

  // Readiness: Only ready when ACTIVE (not standby)
  app.get('/health/ready', (req, res) => {
    const status = lock.getStatus();
    
    if (status.active) {
      res.json({
        status: 'ready',
        role: 'active',
        indexing: true,
      });
    } else if (status.standby) {
      // Standby is "not ready" for traffic routing
      // But the pod should not be restarted
      res.status(503).json({
        status: 'standby',
        role: 'standby',
        indexing: false,
        message: 'Waiting for active instance to release lock',
      });
    } else {
      res.status(503).json({
        status: 'initializing',
        role: 'unknown',
      });
    }
  });

  // Status endpoint (always accessible)
  app.get('/health/status', (req, res) => {
    const status = lock.getStatus();
    res.json({
      role: status.active ? 'active' : (status.standby ? 'standby' : 'initializing'),
      active: status.active,
      standby: status.standby,
    });
  });
}
```

#### 4. Kubernetes deployment configuration

```yaml
# deploy/k8s/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: indexer
spec:
  replicas: 1  # Still only 1, but enables rolling update
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1        # Allow new pod to start
      maxUnavailable: 0  # Keep old pod until new is ready
  template:
    spec:
      terminationGracePeriodSeconds: 60  # Give time for graceful handover
      containers:
      - name: indexer
        livenessProbe:
          httpGet:
            path: /health/live
            port: 3000
          initialDelaySeconds: 30
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /health/ready
            port: 3000
          initialDelaySeconds: 10
          periodSeconds: 5
          # Standby pod will fail readiness, that's expected
        lifecycle:
          preStop:
            exec:
              # Optional: Send notification before SIGTERM
              command: ["/usr/bin/curl", "-X", "POST", "http://localhost:3000/prepare-shutdown"]
```

#### 5. Deploy sequence with zero downtime

```
Time  Old Pod                    New Pod                     Lock State
----  -------------------------  --------------------------  -----------
t0    Active, indexing           -                           Old owns
t1    Active, indexing           Starting (migrations)       Old owns
t2    Active, indexing           Standby (blocking on lock)  Old owns
t3    Receives SIGTERM           Standby (waiting)           Old owns
t4    Finishing current page     Standby (waiting)           Old owns
t5    Releases lock, exits       Acquires lock!              New owns
t6    -                          Active, indexing            New owns
```

**Gap reduced from 10-30s to <1s** (time to finish current page)

### Out of Scope
- Using NOTIFY/LISTEN for explicit handover signal (advisory lock is simpler)
- Supporting multiple active indexers (singleton by design)
- Automatic failover to standby on health check failure (Kubernetes handles this)

### Acceptance Criteria
- [ ] New pod starts in standby mode while old pod is active
- [ ] New pod blocks on `pg_advisory_lock` waiting for release
- [ ] Old pod finishes current page on SIGTERM
- [ ] Old pod releases lock within termination grace period
- [ ] New pod acquires lock immediately after release
- [ ] Indexing gap reduced to <2 seconds
- [ ] `/health/ready` returns 503 for standby pods
- [ ] `/health/status` shows active/standby role
- [ ] Deployment uses `RollingUpdate` with `maxSurge: 1`
- [ ] `terminationGracePeriodSeconds` allows graceful handover
- [ ] Logs clearly show standby → active transition

---

## Priority and Recommended Implementation Order

| Issue | Priority | Impact | Effort | Order |
|-------|----------|--------|--------|-------|
| #411 Distroless | High | Security | Low | 1️⃣ |
| #409 Helm Chart | High | Operations | High | 2️⃣ |
| #412 Zero-downtime | High | SLO | Medium | 3️⃣ |
| #410 Multi-arch | Medium | Dev Experience | Medium | 4️⃣ |

**Rationale:**
1. **Distroless** (#411) - Quick security win, pairs with multi-arch
2. **Helm** (#409) - Enables safe deployments, required for zero-downtime
3. **Zero-downtime** (#412) - Improves SLO, requires Helm rolling updates
4. **Multi-arch** (#410) - Nice to have, can be done anytime

---

## Related Documentation

- [Google Distroless Images](https://github.com/GoogleContainerTools/distroless)
- [Docker Buildx Multi-Platform](https://docs.docker.com/build/building/multi-platform/)
- [Helm Best Practices](https://helm.sh/docs/chart_best_practices/)
- [PostgreSQL Advisory Locks](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)
- [Kubernetes Rolling Updates](https://kubernetes.io/docs/tutorials/kubernetes-basics/update/update-intro/)

---

**Last Updated:** December 19, 2026  
**Maintained By:** D-Indexer Infrastructure Team
