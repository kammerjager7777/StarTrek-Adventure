#!/usr/bin/env bash
# Deploy Star Trek Adventure to Cloud Run (app-level Google sign-in).
# Usage:
#   export PROJECT_ID=...
#   export REGION=us-central1
#   export ALLOWED_USERS='*'                      # or you@example.com,friend@example.com
#   export ACCESS_CONTACT_EMAIL=you@example.com   # optional
#   ./deploy/gcp/deploy.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-sta-bridge}"
REPO="${REPO:-sta}"
ALLOWED_USERS="${ALLOWED_USERS:-${ALLOWED_USER:?Set ALLOWED_USERS}}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/${SERVICE}:latest"

echo "==> Project=$PROJECT_ID Region=$REGION Service=$SERVICE"
gcloud config set project "$PROJECT_ID"

echo "==> Ensure Artifact Registry repo"
gcloud artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$REPO" \
       --repository-format=docker \
       --location="$REGION" \
       --description="Star Trek Adventure images"

echo "==> Configure Docker auth"
gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

echo "==> Build stamp"
node --input-type=module -e '
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
let git = "";
try {
  git = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch { /* ignore */ }
writeFileSync(
  "server/src/build-stamp.json",
  JSON.stringify({ builtAt: new Date().toISOString(), git }) + "\n"
);
console.log("  builtAt", new Date().toISOString(), git);
'

echo "==> Build image (Cloud Build)"
gcloud builds submit --tag "$IMAGE" .

echo "==> Ensure XAI secret"
if ! gcloud secrets describe XAI_API_KEY >/dev/null 2>&1; then
  if [[ -z "${XAI_API_KEY:-}" ]]; then
    echo "Create secret: export XAI_API_KEY=... or gcloud secrets create XAI_API_KEY --data-file=-"
    exit 1
  fi
  printf '%s' "$XAI_API_KEY" | gcloud secrets create XAI_API_KEY --data-file=-
else
  if [[ -n "${XAI_API_KEY:-}" ]]; then
    printf '%s' "$XAI_API_KEY" | gcloud secrets versions add XAI_API_KEY --data-file=-
  fi
fi

# Allow Cloud Run runtime SA to read secret
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
gcloud secrets add-iam-policy-binding XAI_API_KEY \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role="roles/secretmanager.secretAccessor" \
  --quiet

if ! gcloud secrets describe SESSION_SECRET >/dev/null 2>&1; then
  echo "==> Create SESSION_SECRET"
  openssl rand -hex 32 | gcloud secrets create SESSION_SECRET --data-file=-
fi
gcloud secrets add-iam-policy-binding SESSION_SECRET \
  --member="serviceAccount:${RUNTIME_SA}" \
  --role="roles/secretmanager.secretAccessor" \
  --quiet

GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID:-}"
ACCESS_CONTACT_EMAIL="${ACCESS_CONTACT_EMAIL:-}"
FEEDBACK_SHEET_ID="${FEEDBACK_SHEET_ID:-}"
FEEDBACK_SHEET_TAB="${FEEDBACK_SHEET_TAB:-Sheet1}"
FEEDBACK_GCS_BUCKET="${FEEDBACK_GCS_BUCKET:-sta-feedback-3524d3}"
FEEDBACK_PUBLIC_BASE="${FEEDBACK_PUBLIC_BASE:-${SERVICE_URL:-}}"

if gcloud secrets describe GOOGLE_SA_JSON >/dev/null 2>&1; then
  echo "==> Bind GOOGLE_SA_JSON secret"
  gcloud secrets add-iam-policy-binding GOOGLE_SA_JSON \
    --member="serviceAccount:${RUNTIME_SA}" \
    --role="roles/secretmanager.secretAccessor" \
    --quiet
  SECRETS="XAI_API_KEY=XAI_API_KEY:latest,SESSION_SECRET=SESSION_SECRET:latest,GOOGLE_SA_JSON=GOOGLE_SA_JSON:latest"
else
  SECRETS="XAI_API_KEY=XAI_API_KEY:latest,SESSION_SECRET=SESSION_SECRET:latest"
fi

echo "==> Deploy Cloud Run (public HTML + app-level Google allow-list)"
# ^|^ delimiter so ALLOWED_USERS may contain commas
DEPLOY_ENV="^|^NODE_ENV=production|HOST=0.0.0.0|XAI_MODEL=${XAI_MODEL:-grok-4.5}|ALLOWED_USERS=${ALLOWED_USERS}"
if [[ -n "$ACCESS_CONTACT_EMAIL" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|ACCESS_CONTACT_EMAIL=${ACCESS_CONTACT_EMAIL}"
fi
if [[ -n "${XAI_RATE_LIMIT_PER_MIN:-}" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|XAI_RATE_LIMIT_PER_MIN=${XAI_RATE_LIMIT_PER_MIN}"
fi
if [[ -n "${VOICE_RATE_LIMIT_PER_MIN:-}" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|VOICE_RATE_LIMIT_PER_MIN=${VOICE_RATE_LIMIT_PER_MIN}"
fi
# Global limits count per instance, so the real total also depends on --max-instances.
if [[ -n "${XAI_GLOBAL_LIMIT_PER_MIN:-}" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|XAI_GLOBAL_LIMIT_PER_MIN=${XAI_GLOBAL_LIMIT_PER_MIN}"
fi
if [[ -n "${VOICE_GLOBAL_LIMIT_PER_MIN:-}" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|VOICE_GLOBAL_LIMIT_PER_MIN=${VOICE_GLOBAL_LIMIT_PER_MIN}"
fi
if [[ -n "${APP_ORIGIN:-}" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|APP_ORIGIN=${APP_ORIGIN}"
fi
if [[ -n "$GOOGLE_CLIENT_ID" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|GOOGLE_CLIENT_ID=${GOOGLE_CLIENT_ID}"
fi
if [[ -n "$FEEDBACK_SHEET_ID" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|FEEDBACK_SHEET_ID=${FEEDBACK_SHEET_ID}"
fi
if [[ -n "$FEEDBACK_SHEET_TAB" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|FEEDBACK_SHEET_TAB=${FEEDBACK_SHEET_TAB}"
fi
if [[ -n "$FEEDBACK_GCS_BUCKET" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|FEEDBACK_GCS_BUCKET=${FEEDBACK_GCS_BUCKET}"
fi
if [[ -n "$FEEDBACK_PUBLIC_BASE" ]]; then
  DEPLOY_ENV="${DEPLOY_ENV}|FEEDBACK_PUBLIC_BASE=${FEEDBACK_PUBLIC_BASE}"
fi

gcloud run deploy "$SERVICE" \
  --image="$IMAGE" \
  --region="$REGION" \
  --platform=managed \
  --port=8080 \
  --memory=1Gi \
  --cpu=1 \
  --timeout=300 \
  --concurrency=20 \
  --min-instances=0 \
  --max-instances=3 \
  --cpu-boost \
  --set-env-vars="$DEPLOY_ENV" \
  --set-secrets="$SECRETS" \
  --allow-unauthenticated \
  --no-iap \
  --ingress=all

URL="$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
echo ""
echo "Deployed: $URL"
echo "Sign-in is the LCARS access page. ALLOWED_USERS=$ALLOWED_USERS"
echo ""
