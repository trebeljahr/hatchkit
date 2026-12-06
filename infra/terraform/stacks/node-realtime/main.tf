# main.tf — Node realtime stack: Hetzner server + INWX DNS + S3 bucket.
#
# WHAT THIS FILE DOES:
# 1. Configures providers (Hetzner, INWX, MinIO/S3) with your credentials
# 2. Creates an SSH key in Hetzner Cloud
# 3. Creates a firewall (optional but recommended)
# 4. Creates the server with cloud-init for first-boot setup
# 5. Creates DNS A/AAAA records for each subdomain
# 6. Creates an S3 bucket on Hetzner Object Storage (optional)
#
# HOW TO RUN:
#   cd terraform/stacks/node-realtime
#   export TF_VAR_hcloud_token="your-hetzner-token"
#   export TF_VAR_inwx_username="your-inwx-user"
#   export TF_VAR_inwx_password="your-inwx-pass"
#   export TF_VAR_s3_access_key="your-hetzner-s3-access-key"
#   export TF_VAR_s3_secret_key="your-hetzner-s3-secret-key"
#   terraform init        # downloads providers, creates lock file
#   terraform plan        # dry run — shows what WOULD happen
#   terraform apply       # actually creates resources
#
# IMPORTANT: `terraform plan` is your best friend. ALWAYS run it before apply.
# Read the output carefully — it shows creates (+), changes (~), and
# destroys (-). Never blindly apply.

# ---------------------------------------------------------------------------
# Provider configuration
# ---------------------------------------------------------------------------

# Each provider block tells Terraform how to authenticate with a service.
# Think of it like a database connection config.

provider "hcloud" {
  token = var.hcloud_token
  # This token has FULL access to your Hetzner project.
  # Create a dedicated project for each environment (staging, prod)
  # so a leaked token can't nuke everything.
}

provider "inwx" {
  username = var.inwx_username
  password = var.inwx_password
  # GOTCHA: INWX has a sandbox environment for testing. If you want to test
  # without touching real DNS, set `sandbox = true` here. But remember to
  # remove it before going to production — I've seen people debug for hours
  # because records were going to sandbox.
}

# Cloudflare is declared unconditionally alongside INWX so the stack can
# switch between them via var.dns_provider. Terraform only initializes a
# provider when a resource references it, so leaving api_token = "" is
# harmless when dns_provider = "inwx".
provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

# The MinIO provider speaks the S3 protocol. We point it at Hetzner's
# S3-compatible endpoint. Despite the provider name, this has nothing to do
# with running MinIO yourself — it's just an S3 client that can create buckets.
provider "minio" {
  minio_server   = "${var.s3_location}.your-objectstorage.com"
  minio_user     = var.s3_access_key
  minio_password = var.s3_secret_key
  minio_region   = var.s3_location
  minio_ssl      = true
  # minio_ssl = true means it connects over HTTPS (port 443).
  # Hetzner Object Storage only accepts HTTPS, so this must be true.
}

# ---------------------------------------------------------------------------
# SSH key
# ---------------------------------------------------------------------------

# Upload your SSH public key to Hetzner so it gets injected into new servers.
# This is the same key you use for `ssh root@your-server`.

resource "hcloud_ssh_key" "deploy" {
  name       = var.ssh_key_name
  public_key = var.ssh_public_key
}

# ---------------------------------------------------------------------------
# Firewall
# ---------------------------------------------------------------------------

# A Hetzner Cloud Firewall is like a security group — it filters traffic
# BEFORE it reaches your server. This is defense in depth: even if your
# server's iptables are misconfigured, the firewall still blocks bad ports.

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
  # `count` is a Terraform meta-argument. When 0, the resource isn't created.
  # This is the standard pattern for optional resources.

  name = "${var.server_name}-fw"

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

  # Outbound — allow all (restricting at Hetzner level breaks apt, Tailscale, Docker)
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

# This creates the actual VPS. The cloud-init file runs on first boot
# to install packages, configure fail2ban, set up swap, etc.

resource "hcloud_server" "main" {
  name        = var.server_name
  image       = "ubuntu-24.04"
  server_type = var.server_type
  location    = var.server_location
  ssh_keys    = [hcloud_ssh_key.deploy.id]

  # cloud-init: this YAML runs once on first boot. It's the same file
  # your existing create-hetzner-server.sh passes to `hcloud server create`.
  #
  # `file()` reads a local file at plan time. The path is relative to
  # the directory where you run `terraform plan`.
  user_data = file("${path.module}/../../../cloud-init/ubuntu-24.04-hardened.yaml")
  # path.module = directory of THIS .tf file (terraform/stacks/node-realtime/)
  # We go up 3 levels to reach the repo root, then into cloud-init/.

  # user_data and the SSH key only matter at first boot; the cloud-init file
  # is shared by every stack, so an edit to it must not rebuild live servers.
  lifecycle {
    ignore_changes = [user_data, ssh_keys, image]
  }

  # Attach the firewall if enabled.
  # `one()` extracts the single element from a list, or null if empty.
  # We need this because count-created resources are always lists.
  firewall_ids = var.firewall_enabled ? [one(hcloud_firewall.web[*].id)] : []

  labels = {
    role = "coolify"
    env  = "production"
    app  = var.server_name
  }

  # IMPORTANT: public_net is enabled by default, giving you both IPv4 and IPv6.
  # If you only want IPv6 (cheaper, no IPv4 fee), you'd set:
  #   public_net { ipv4_enabled = false; ipv6_enabled = true }
  # But many services still need IPv4, so we keep both.
}

# ---------------------------------------------------------------------------
# DNS records
# ---------------------------------------------------------------------------
#
# We dispatch DNS to one of two modules based on var.dns_provider. The
# unused module is gated to count=0 and never runs. This keeps the stack
# file small and lets us share the DNS logic with other stacks through
# modules/inwx-dns/ and modules/cloudflare-dns/.
#
# Both modules use `for_each` internally on the subdomains map — the same
# safety property as before (adding/removing one subdomain doesn't churn
# the others).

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
# S3 bucket (Hetzner Object Storage)
# ---------------------------------------------------------------------------

# Creates a bucket on Hetzner Object Storage for app assets (uploads,
# images, etc.). The bucket is created via the S3 API using the MinIO
# provider — no Hetzner-specific API needed for this part.
#
# WHAT YOU GET:
# - A bucket at https://<s3_location>.your-objectstorage.com/<bucket-name>
# - Accessible with the same S3 credentials you passed to Terraform
# - Your app uses these credentials + endpoint + bucket name to read/write
#
# LIFECYCLE NOTE:
# `terraform destroy` will try to delete the bucket. If it contains objects,
# the delete will fail (S3 won't delete non-empty buckets). You'd need to
# empty it first. This is a safety feature — you won't accidentally lose
# uploads by running destroy.

resource "minio_s3_bucket" "assets" {
  count = var.s3_enabled ? 1 : 0

  bucket = var.s3_bucket_name
  acl    = var.s3_bucket_acl

  # GOTCHA: Bucket names are globally unique across all Hetzner Object
  # Storage users. If your name is taken, you'll get an error.
  # Use a specific name like "myapp-assets-prod" or add a random suffix.
}

# ---------------------------------------------------------------------------
# S3 CORS configuration
# ---------------------------------------------------------------------------

# If your app does direct browser uploads to S3 (e.g. drag-and-drop file
# upload that goes straight to the bucket), the browser needs CORS headers
# from the S3 endpoint. Without this, the browser blocks the upload.
#
# This allows your app domain to make PUT/POST requests directly to the bucket.
# If your app proxies uploads through the backend instead, this isn't strictly
# needed — but it doesn't hurt to have it.

resource "minio_s3_bucket_cors_configuration" "assets" {
  count = var.s3_enabled ? 1 : 0

  bucket = minio_s3_bucket.assets[0].bucket

  cors_rule {
    allowed_headers = ["*"]
    allowed_methods = ["GET", "PUT", "POST"]
    allowed_origins = ["https://*"]
    # In production, tighten this to your actual domain:
    # allowed_origins = ["https://myapp.example.com"]
    max_age_seconds = 3600
  }
}
