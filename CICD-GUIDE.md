# CI/CD Pipeline: GKE Deployment Guide

This guide walks through deploying the Todo app (FastAPI + React + PostgreSQL) to Google Kubernetes Engine using GitHub Actions.

---

## Architecture Overview

```
GitHub (push to main)
        │
        ▼
GitHub Actions
  ├── Build backend Docker image
  ├── Build frontend Docker image
  └── Push both to Artifact Registry
        │
        ▼
GKE Cluster (todo-cluster)
  └── Namespace: todo-app
        ├── Deployment: backend  (2 replicas) ──► ClusterIP Service :8000
        └── Deployment: frontend (2 replicas) ──► LoadBalancer Service :80
                                                        │
                                                        ▼
                                              Public IP (GCP Load Balancer)
                                                        │
                                              nginx proxies /api/* ──► backend:8000

Database: Cloud SQL (PostgreSQL 16) — accessed via DATABASE_URL secret
Images:   Artifact Registry  REGION-docker.pkg.dev/PROJECT/todo-app/backend|frontend
```

---

## Prerequisites

- GCP account with billing enabled
- `gcloud` CLI installed and initialized
- `kubectl` CLI installed
- `docker` CLI installed
- GitHub repository with this code

---

## Phase 1 — GCP Project Setup

```bash
# Set your project ID (replace with yours)
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export CLUSTER_NAME="todo-cluster"

gcloud config set project $PROJECT_ID
gcloud config set compute/region $REGION
```

---

## Phase 2 — Enable Required GCP APIs

```bash
gcloud services enable \
  container.googleapis.com \
  artifactregistry.googleapis.com \
  sqladmin.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com
```

This takes ~2 minutes. All six APIs are required.

---

## Phase 3 — Artifact Registry (Docker image storage)

```bash
gcloud artifacts repositories create todo-app \
  --repository-format=docker \
  --location=$REGION \
  --description="Todo app container images"

# Verify
gcloud artifacts repositories list --location=$REGION
```

Your image URL prefix will be:
```
us-central1-docker.pkg.dev/YOUR_PROJECT_ID/todo-app/
```

---

## Phase 4 — GKE Cluster

```bash
gcloud container clusters create $CLUSTER_NAME \
  --region=$REGION \
  --num-nodes=2 \
  --machine-type=e2-medium \
  --enable-autoscaling \
  --min-nodes=1 \
  --max-nodes=4 \
  --workload-pool=${PROJECT_ID}.svc.id.goog \
  --enable-ip-alias

# Get credentials to use kubectl locally
gcloud container clusters get-credentials $CLUSTER_NAME --region=$REGION
```

Cluster creation takes ~5 minutes.

> **Cost note:** e2-medium = ~$0.033/hr per node. 2 nodes ≈ $48/month.
> For testing, use `--machine-type=e2-micro` and `--num-nodes=1`.

---

## Phase 5 — Cloud SQL (PostgreSQL Database)

```bash
# Create the Cloud SQL instance
gcloud sql instances create todo-db \
  --database-version=POSTGRES_16 \
  --tier=db-f1-micro \
  --region=$REGION \
  --storage-size=10GB \
  --storage-auto-increase

# Set the postgres user password
gcloud sql users set-password postgres \
  --instance=todo-db \
  --password="YourSecurePassword123!"

# Create the application database
gcloud sql databases create tododb --instance=todo-db

# Get the public IP of the Cloud SQL instance
gcloud sql instances describe todo-db --format='value(ipAddresses[0].ipAddress)'
```

Your DATABASE_URL will be:
```
postgresql://postgres:YourSecurePassword123!@<CLOUD_SQL_IP>:5432/tododb
```

> **Alternative:** If you already have a running PostgreSQL server (like your existing
> `104.197.10.128`), skip this phase and use that DATABASE_URL directly.

---

## Phase 6 — IAM Service Account for GitHub Actions

```bash
export SA_NAME="github-actions-sa"
export SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

# Create the service account
gcloud iam service-accounts create $SA_NAME \
  --display-name="GitHub Actions CI/CD Service Account"

# Grant Artifact Registry write access (push images)
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/artifactregistry.writer"

# Grant GKE developer access (kubectl apply)
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/container.developer"

# Grant Cloud SQL client (if using Cloud SQL)
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/cloudsql.client"
```

---

## Phase 7 — Workload Identity Federation (Keyless GitHub Auth)

This lets GitHub Actions authenticate to GCP without storing long-lived JSON keys.

```bash
# Create the Workload Identity Pool
gcloud iam workload-identity-pools create github-pool \
  --location=global \
  --display-name="GitHub Actions Pool"

# Create the OIDC provider (replace GITHUB_USERNAME/REPO_NAME)
gcloud iam workload-identity-pools providers create-oidc github-provider \
  --workload-identity-pool=github-pool \
  --location=global \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='GITHUB_USERNAME/REPO_NAME'"

# Get the full provider resource name
export WORKLOAD_IDENTITY_PROVIDER=$(
  gcloud iam workload-identity-pools providers describe github-provider \
    --workload-identity-pool=github-pool \
    --location=global \
    --format='value(name)'
)
echo "Provider: $WORKLOAD_IDENTITY_PROVIDER"

# Allow the GitHub repo to impersonate the service account
gcloud iam service-accounts add-iam-policy-binding $SA_EMAIL \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/${WORKLOAD_IDENTITY_PROVIDER%/providers/*}/attribute.repository/GITHUB_USERNAME/REPO_NAME"
```

The provider value you need for GitHub Secrets looks like:
```
projects/123456789/locations/global/workloadIdentityPools/github-pool/providers/github-provider
```

---

## Phase 8 — GitHub Repository Secrets

Go to your GitHub repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**

Add these secrets:

| Secret Name | Value | How to get it |
|-------------|-------|---------------|
| `GCP_PROJECT_ID` | `your-gcp-project-id` | `gcloud config get project` |
| `GKE_REGION` | `us-central1` | The region you used above |
| `GKE_CLUSTER_NAME` | `todo-cluster` | The cluster name you created |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/.../providers/github-provider` | Output of Phase 7 |
| `GCP_SERVICE_ACCOUNT` | `github-actions-sa@PROJECT.iam.gserviceaccount.com` | `echo $SA_EMAIL` |
| `DATABASE_URL` | `postgresql://postgres:pass@HOST:5432/tododb` | Cloud SQL IP from Phase 5 |

---

## Phase 9 — Kubernetes Manifests

The `k8s/` directory contains three files:

| File | Purpose |
|------|---------|
| `k8s/namespace.yaml` | Creates the `todo-app` namespace |
| `k8s/backend.yaml` | FastAPI Deployment (2 replicas) + ClusterIP Service |
| `k8s/frontend.yaml` | React/nginx Deployment (2 replicas) + LoadBalancer Service |

**How image injection works:**

The manifests use `BACKEND_IMAGE` / `FRONTEND_IMAGE` as placeholders.
The CI/CD pipeline replaces these at deploy time with:
```
us-central1-docker.pkg.dev/PROJECT/todo-app/backend:GIT_SHA
```

This ensures every deployment is tagged with a specific immutable commit SHA.

**How nginx proxying works in K8s:**

The frontend's `nginx.conf` proxies `/api/*` to `http://backend:8000`.
In Kubernetes, `backend` resolves to the backend ClusterIP Service via DNS —
no changes to nginx.conf are needed.

---

## Phase 10 — GitHub Actions Pipeline

The pipeline is at `.github/workflows/deploy.yml` and has two jobs:

### Job 1: `build-and-push` (runs on every push to main + PRs)
1. Authenticate to GCP via Workload Identity Federation
2. Build backend Docker image → push to Artifact Registry with `git sha` + `latest` tags
3. Build frontend Docker image → push to Artifact Registry with `git sha` + `latest` tags

### Job 2: `deploy` (runs only on push to main, after build succeeds)
1. Authenticate to GCP
2. Get GKE cluster credentials
3. Apply `k8s/namespace.yaml`
4. Create/update the `todo-db-secret` K8s secret from `DATABASE_URL` GitHub secret
5. Inject the image SHA into `k8s/backend.yaml` and apply
6. Inject the image SHA into `k8s/frontend.yaml` and apply
7. Wait for rollouts to complete
8. Print the LoadBalancer external IP

---

## Phase 11 — First Deployment

Push to the main branch to trigger the pipeline:

```bash
git add .
git commit -m "Add CI/CD pipeline and K8s manifests"
git push origin main
```

Watch it in **GitHub → Actions tab**.

After ~5 minutes, get your app's public IP:
```bash
kubectl get service frontend -n todo-app
# NAME       TYPE           CLUSTER-IP    EXTERNAL-IP      PORT(S)
# frontend   LoadBalancer   10.96.x.x     34.xxx.xxx.xxx   80:32xxx/TCP
```

Open `http://34.xxx.xxx.xxx` in your browser.

---

## Verify the Deployment

```bash
# Check all pods are running
kubectl get pods -n todo-app

# Check services
kubectl get services -n todo-app

# View backend logs
kubectl logs -l app=backend -n todo-app --tail=50

# Test the health endpoint
curl http://<EXTERNAL_IP>/api/health
```

---

## Troubleshooting

### ImagePullBackOff
```bash
kubectl describe pod <pod-name> -n todo-app
```
Cause: GKE can't pull from Artifact Registry.
Fix: Ensure the GKE node service account has `roles/artifactregistry.reader`:
```bash
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:$(gcloud container clusters describe $CLUSTER_NAME \
    --region=$REGION --format='value(nodeConfig.serviceAccount)')" \
  --role="roles/artifactregistry.reader"
```

### CrashLoopBackOff on backend
```bash
kubectl logs deployment/backend -n todo-app
```
Cause: `DATABASE_URL` secret is wrong or DB is unreachable.
Fix: Verify the secret and that the Cloud SQL IP is accessible from GKE.

### Workload Identity auth fails in GitHub Actions
Ensure:
1. `permissions: id-token: write` is in the workflow job
2. The `attribute-condition` in Phase 7 matches your exact `GITHUB_USERNAME/REPO_NAME`
3. The `--workload-pool` flag was added when creating the GKE cluster

### Frontend shows blank page / API 502
The nginx `proxy_pass` target is `http://backend:8000`. Verify:
```bash
kubectl get service backend -n todo-app   # should show ClusterIP
kubectl get pods -l app=backend -n todo-app  # should show Running
```

---

## Cost Estimate (us-central1)

| Resource | Spec | $/month |
|----------|------|---------|
| GKE cluster (2 nodes) | e2-medium | ~$48 |
| Cloud SQL | db-f1-micro | ~$10 |
| Artifact Registry | ~1 GB storage | ~$0.10 |
| Cloud Load Balancer | 1 forwarding rule | ~$18 |
| **Total** | | **~$76/month** |

To minimize cost during development: use 1 node (`--num-nodes=1`) and `db-f1-micro`.

---

## Directory Structure After Setup

```
devopspractice/
├── .github/
│   └── workflows/
│       └── deploy.yml          ← GitHub Actions pipeline
├── backend/
│   ├── Dockerfile
│   ├── main.py
│   ├── models.py
│   ├── schemas.py
│   ├── database.py
│   └── requirements.txt
├── frontend/
│   ├── Dockerfile
│   ├── nginx.conf
│   ├── vite.config.js
│   └── src/
├── k8s/
│   ├── namespace.yaml          ← K8s namespace
│   ├── backend.yaml            ← Backend Deployment + Service
│   └── frontend.yaml           ← Frontend Deployment + Service
├── docker-compose.yml          ← Local development
└── CICD-GUIDE.md               ← This file
```
