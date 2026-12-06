# main.tf — GPU inference stack: Hetzner API server + DNS + dual S3 buckets.
#
# ARCHITECTURE:
# This stack provisions the "orchestration layer" — the web API server that
# receives photo uploads, dispatches GPU inference jobs, and serves results.
# The GPU inference itself runs on an external platform (Modal, RunPod, or
# AWS Batch), NOT on this server.
#
#   User → Hetzner VPS (FastAPI) → Modal/RunPod (GPU) → S3 (GLB output)
#                                                              ↓
#                                              Shopify storefront (R3F viewer)
#
# Two S3 buckets:
#   1. Uploads bucket: receives user photos (private, presigned URL upload)
#   2. Models bucket: stores generated GLB files (private, CDN-fronted)
#
# HOW TO RUN:
#   cd terraform/stacks/gpu-inference
#   export TF_VAR_hcloud_token="..."
#   export TF_VAR_inwx_username="..."
#   export TF_VAR_inwx_password="..."
#   export TF_VAR_s3_access_key="..."
#   export TF_VAR_s3_secret_key="..."
#   terraform init
#   terraform plan
#   terraform apply

# ---------------------------------------------------------------------------
# Provider configuration
# ---------------------------------------------------------------------------

provider "hcloud" {
  token = var.hcloud_token
}

provider "inwx" {
  username = var.inwx_username
  password = var.inwx_password
}

# Cloudflare is declared alongside INWX so this stack can swap DNS providers
# via var.dns_provider. Terraform only initializes a provider when a resource
# references it, so the unused one sits idle with empty credentials.
provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

provider "minio" {
  minio_server   = "${var.s3_location}.your-objectstorage.com"
  minio_user     = var.s3_access_key
  minio_password = var.s3_secret_key
  minio_region   = var.s3_location
  minio_ssl      = true
}

# ---------------------------------------------------------------------------
# SSH key
# ---------------------------------------------------------------------------

resource "hcloud_ssh_key" "deploy" {
  name       = var.ssh_key_name
  public_key = var.ssh_public_key
}

# ---------------------------------------------------------------------------
# Firewall
# ---------------------------------------------------------------------------

# Cloudflare's ranges come from the snapshot `hatchkit host updates` checks
# against Cloudflare's live list (modules/cloudflare-ips).
module "cloudflare_ips" {
  source = "../../modules/cloudflare-ips"
}

locals {
  # Every hostname this stack creates goes through Cloudflare's proxy.
  dns_proxied = var.dns_provider == "cloudflare" && var.cloudflare_proxied

  # 80/443: what the operator set, else Cloudflare only when the records are
  # proxied (nobody else has a reason to reach the origin), else everyone.
  http_source_ips = var.http_source_ips != null ? var.http_source_ips : (
    local.dns_proxied ? module.cloudflare_ips.cidrs : ["0.0.0.0/0", "::/0"]
  )

  # 8000 stays closed unless the operator names their own address, and
  # closes again with coolify_bootstrapped = true.
  coolify_bootstrap_source_ips = var.coolify_bootstrapped ? [] : var.coolify_bootstrap_source_ips
}

resource "hcloud_firewall" "web" {
  count = var.firewall_enabled ? 1 : 0
  name  = "${var.server_name}-fw"

  # SSH. ssh_source_ips has no default: you choose who reaches port 22.
  # [] makes no rule at all (Hetzner rejects a rule with no sources), which
  # closes public SSH; do that only once SSH over Tailscale works.
  dynamic "rule" {
    for_each = length(var.ssh_source_ips) > 0 ? [1] : []
    content {
      description = "SSH"
      direction   = "in"
      protocol    = "tcp"
      port        = "22"
      source_ips  = var.ssh_source_ips
    }
  }

  # HTTP/HTTPS for Coolify's Traefik proxy. See local.http_source_ips.
  dynamic "rule" {
    for_each = length(local.http_source_ips) > 0 ? [1] : []
    content {
      description = "HTTP"
      direction   = "in"
      protocol    = "tcp"
      port        = "80"
      source_ips  = local.http_source_ips
    }
  }

  dynamic "rule" {
    for_each = length(local.http_source_ips) > 0 ? [1] : []
    content {
      description = "HTTPS"
      direction   = "in"
      protocol    = "tcp"
      port        = "443"
      source_ips  = local.http_source_ips
    }
  }

  # Coolify's dashboard on 8000 is closed by default. A fresh Coolify makes
  # whoever registers first the admin, and Docker publishes the port past
  # UFW, so this rule is the only thing between the internet and that form.
  # Do the first setup through an SSH tunnel:
  #   ssh -L 8000:localhost:8000 root@<server-ip>   then http://localhost:8000
  # coolify_bootstrap_source_ips opens it to named addresses instead.
  dynamic "rule" {
    for_each = length(local.coolify_bootstrap_source_ips) > 0 ? [1] : []
    content {
      description = "Coolify dashboard (first setup only)"
      direction   = "in"
      protocol    = "tcp"
      port        = "8000"
      source_ips  = local.coolify_bootstrap_source_ips
    }
  }

  rule {
    description     = "All TCP outbound"
    direction       = "out"
    protocol        = "tcp"
    port            = "1-65535"
    destination_ips = ["0.0.0.0/0", "::/0"]
  }

  rule {
    description     = "All UDP outbound"
    direction       = "out"
    protocol        = "udp"
    port            = "1-65535"
    destination_ips = ["0.0.0.0/0", "::/0"]
  }

  rule {
    description     = "ICMP outbound"
    direction       = "out"
    protocol        = "icmp"
    destination_ips = ["0.0.0.0/0", "::/0"]
  }
}

# ---------------------------------------------------------------------------
# Server
# ---------------------------------------------------------------------------

resource "hcloud_server" "main" {
  name        = var.server_name
  image       = "ubuntu-24.04"
  server_type = var.server_type
  location    = var.server_location
  ssh_keys    = [hcloud_ssh_key.deploy.id]

  user_data = file("${path.module}/../../../cloud-init/ubuntu-24.04-hardened.yaml")

  # user_data and the SSH key only matter at first boot; the cloud-init file
  # is shared by every stack, so an edit to it must not rebuild live servers.
  lifecycle {
    ignore_changes = [user_data, ssh_keys, image]
  }

  firewall_ids = var.firewall_enabled ? [one(hcloud_firewall.web[*].id)] : []

  labels = {
    role = "coolify"
    env  = "production"
    app  = var.server_name
  }
}

# ---------------------------------------------------------------------------
# DNS records — dispatched to one of two modules based on var.dns_provider.
# ---------------------------------------------------------------------------

module "dns_inwx" {
  count  = var.dns_provider == "inwx" ? 1 : 0
  source = "../../modules/inwx-dns"

  domain     = var.domain
  subdomains = var.subdomains
  ipv4       = hcloud_server.main.ipv4_address
  ipv6       = hcloud_server.main.ipv6_address
  ttl        = var.dns_ttl
}

module "dns_cloudflare" {
  count  = var.dns_provider == "cloudflare" ? 1 : 0
  source = "../../modules/cloudflare-dns"

  domain     = var.domain
  subdomains = var.subdomains
  ipv4       = hcloud_server.main.ipv4_address
  ipv6       = hcloud_server.main.ipv6_address
  ttl        = var.dns_ttl
  proxied    = var.cloudflare_proxied

  allow_overwrite = var.dns_allow_overwrite
}

# ---------------------------------------------------------------------------
# S3 bucket: uploads (user-submitted photos)
# ---------------------------------------------------------------------------

resource "minio_s3_bucket" "uploads" {
  count  = var.s3_enabled ? 1 : 0
  bucket = var.s3_uploads_bucket_name
  acl    = "private"
}

resource "minio_s3_bucket_cors_configuration" "uploads" {
  count  = var.s3_enabled ? 1 : 0
  bucket = minio_s3_bucket.uploads[0].bucket

  cors_rule {
    allowed_headers = ["*"]
    allowed_methods = ["GET", "PUT", "POST"]
    allowed_origins = ["https://*"]
    # Tighten to your domain in production:
    # allowed_origins = ["https://3d.example.com"]
    max_age_seconds = 3600
  }
}

# ---------------------------------------------------------------------------
# S3 bucket: models (generated GLB files)
# ---------------------------------------------------------------------------

resource "minio_s3_bucket" "models" {
  count  = var.s3_enabled ? 1 : 0
  bucket = var.s3_models_bucket_name
  acl    = "private"
  # GLB files are served via presigned URLs or through a CDN (Cloudflare).
  # Never public-read — you want to track access and enforce rate limits.
}

resource "minio_s3_bucket_cors_configuration" "models" {
  count  = var.s3_enabled ? 1 : 0
  bucket = minio_s3_bucket.models[0].bucket

  cors_rule {
    allowed_headers = ["*"]
    # GET only — models bucket is read-only from the browser.
    # The GPU pipeline writes to it server-side.
    allowed_methods = ["GET", "HEAD"]
    allowed_origins = ["https://*"]
    max_age_seconds = 3600
  }
}
