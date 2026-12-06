# variables.tf — All inputs for the gpu-inference stack.
#
# This stack provisions a Hetzner VPS for the web API + job dispatcher,
# DNS records, and two S3 buckets (one for user uploads, one for generated
# 3D models). The actual GPU inference runs on an external platform
# (Modal, RunPod, or AWS Batch) — configured in the app env, not here.
#
# The Hetzner server does NOT need a GPU. It runs Coolify with a FastAPI
# container that receives photo uploads, dispatches GPU jobs, and serves
# the resulting GLB files via presigned URLs.

# ---------------------------------------------------------------------------
# Hetzner Cloud
# ---------------------------------------------------------------------------

variable "hcloud_token" {
  description = "Hetzner Cloud API token. Best set via TF_VAR_hcloud_token env var."
  type        = string
  sensitive   = true
}

variable "server_name" {
  description = "Name for the Hetzner server (e.g. 'photo3d-prod')."
  type        = string
  default     = "gpu-inference-api"
}

variable "server_type" {
  description = <<-EOT
    Hetzner server type for the API server. This does NOT need a GPU —
    it's just the web API that dispatches jobs to an external GPU platform.
    cpx21 = 3 vCPU / 4 GB (fine for low traffic)
    cpx31 = 4 vCPU / 8 GB (if you need more headroom for concurrent uploads)
  EOT
  type        = string
  default     = "cpx21"
}

variable "server_location" {
  description = "Hetzner datacenter location. nbg1 = Nuremberg, fsn1 = Falkenstein, hel1 = Helsinki."
  type        = string
  default     = "nbg1"
}

variable "ssh_public_key" {
  description = "Your SSH public key content (the string from ~/.ssh/id_ed25519.pub)."
  type        = string
}

variable "ssh_key_name" {
  description = "Label for the SSH key in Hetzner Cloud."
  type        = string
  default     = "deploy-key"
}

# ---------------------------------------------------------------------------
# DNS provider selection
# ---------------------------------------------------------------------------

variable "dns_provider" {
  description = <<-EOT
    Which DNS provider to use. One of: "inwx", "cloudflare".

    "inwx"       — records are created in INWX's nameservers.
    "cloudflare" — records are created in an existing Cloudflare zone.
                   The zone must already exist — create it via the CF
                   dashboard or cf-import.sh before running this stack.
  EOT
  type        = string
  default     = "inwx"

  validation {
    condition     = contains(["inwx", "cloudflare"], var.dns_provider)
    error_message = "dns_provider must be 'inwx' or 'cloudflare'."
  }
}

# ---------------------------------------------------------------------------
# INWX DNS
# ---------------------------------------------------------------------------
#
# NOTE: Required even when dns_provider = "cloudflare". The INWX Terraform
# provider calls account.login during Configure() before checking whether
# any resource uses it. See node-realtime/variables.tf for the full story.

variable "inwx_username" {
  description = "INWX account username. Required regardless of dns_provider. Best set via TF_VAR_inwx_username env var."
  type        = string
  sensitive   = true
  default     = ""
}

variable "inwx_password" {
  description = "INWX account password. Required regardless of dns_provider. Best set via TF_VAR_inwx_password env var."
  type        = string
  sensitive   = true
  default     = ""
}

# ---------------------------------------------------------------------------
# Cloudflare DNS (used when dns_provider = "cloudflare")
# ---------------------------------------------------------------------------

variable "cloudflare_api_token" {
  description = <<-EOT
    Cloudflare API token with Zone:Zone:Edit + Zone:DNS:Edit on the target
    zone. Best set via TF_VAR_cloudflare_api_token env var.

    Default is a format-valid placeholder so the CF provider sits idle
    when dns_provider = "inwx" (the CF provider validates token format at
    configure time even if no resource uses it).
  EOT
  type        = string
  sensitive   = true
  default     = "unused_placeholder_token_000000000000000"
}

variable "cloudflare_proxied" {
  description = "If true, records are orange-cloud (proxied through Cloudflare's CDN/WAF). Ignored when dns_provider = 'inwx'."
  type        = bool
  default     = true
}

variable "domain" {
  description = "Base domain (e.g. 'example.com'). Must already exist as a zone at the chosen DNS provider."
  type        = string
}

variable "subdomains" {
  description = <<-EOT
    Map of subdomain names to their purpose. Each gets A + AAAA records.

    Example for a photo-to-3D service:
      subdomains = {
        "3d"        = "Web app + upload UI"
        "api.3d"    = "REST API for model generation"
        "admin"     = "Coolify dashboard"
      }
  EOT
  type        = map(string)
  default = {
    "3d"     = "Web app + upload UI"
    "api.3d" = "REST API"
  }
}

variable "dns_ttl" {
  description = "TTL for DNS records in seconds. 300 during setup, 3600 for production."
  type        = number
  default     = 3600
}

# ---------------------------------------------------------------------------
# Firewall
# ---------------------------------------------------------------------------

variable "firewall_enabled" {
  description = "Whether to create a Hetzner Cloud firewall. Recommended: true."
  type        = bool
  default     = true
}

variable "ssh_source_ips" {
  description = <<-EOT
    Source CIDRs allowed to reach SSH (22) from the internet. No default: an
    open port 22 is a choice, not something a stack should hand you.

      ["203.0.113.7/32"]      your own address, for the first Ansible run
      []                      no public SSH. Use it once SSH over Tailscale
                              works: the tailnet does not come in through
                              this rule.
      ["0.0.0.0/0", "::/0"]   everyone, as this stack did before the variable
                              existed. A stack made back then keeps its
                              firewall unchanged with this value.

    LOCK-OUT RISK: after an apply with a value that leaves out the address
    you connect from, you cannot open a new SSH session. Before you narrow
    it, confirm a second way in (SSH over Tailscale, or the Hetzner web
    console), and read the rule change in `terraform plan`.
  EOT
  type        = list(string)
}

variable "http_source_ips" {
  description = <<-EOT
    Source CIDRs allowed on 80/443. null (the default) decides from DNS:
    Cloudflare's ranges when dns_provider = "cloudflare" and
    cloudflare_proxied = true, everyone otherwise. Let's Encrypt HTTP-01
    still works through the proxy.

    Set ["0.0.0.0/0", "::/0"] when the server also answers hostnames that
    are not proxied (records outside this stack, DNS-only records, a
    TLS-ALPN challenge). [] closes both ports.

    A stack applied before this variable existed, with proxied DNS, shows
    80/443 narrowing to Cloudflare in its next plan.
  EOT
  type        = list(string)
  default     = null
}

variable "coolify_bootstrap_source_ips" {
  description = <<-EOT
    Source CIDRs allowed on Coolify's dashboard port (8000) until
    coolify_bootstrapped = true. Default [] keeps it closed: do the first
    setup through `ssh -L 8000:localhost:8000 root@<server-ip>` or over
    Tailscale. A fresh Coolify gives the first person to register the admin
    account, so the whole internet is refused here; name your own address
    (e.g. ["203.0.113.7/32"]) if you cannot tunnel.
  EOT
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for cidr in var.coolify_bootstrap_source_ips : !can(regex("/0$", cidr))])
    error_message = "coolify_bootstrap_source_ips must name specific addresses (e.g. 203.0.113.7/32), not 0.0.0.0/0 or ::/0."
  }
}

variable "coolify_bootstrapped" {
  description = <<-EOT
    true closes port 8000 whatever coolify_bootstrap_source_ips says. Set it
    once Coolify answers on its HTTPS domain. With the default
    coolify_bootstrap_source_ips = [] the port is closed either way.

    A stack applied while this was false, before
    coolify_bootstrap_source_ips existed, had 8000 open to everyone: its
    next plan removes that rule.
  EOT
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# S3: Uploads bucket (user-uploaded photos)
# ---------------------------------------------------------------------------

variable "s3_enabled" {
  description = "Whether to create S3 buckets on Hetzner Object Storage."
  type        = bool
  default     = true
}

variable "s3_access_key" {
  description = "Hetzner Object Storage access key. Best set via TF_VAR_s3_access_key env var."
  type        = string
  sensitive   = true
  default     = ""
}

variable "s3_secret_key" {
  description = "Hetzner Object Storage secret key. Best set via TF_VAR_s3_secret_key env var."
  type        = string
  sensitive   = true
  default     = ""
}

variable "s3_location" {
  description = "Hetzner Object Storage location. Use the same location as the server."
  type        = string
  default     = "nbg1"
}

variable "s3_uploads_bucket_name" {
  description = <<-EOT
    Bucket for user-uploaded photos. Private, presigned URL access only.
    Photos are uploaded here, then sent to the GPU pipeline for processing.
    Consider adding a lifecycle policy to delete uploads after N days.
  EOT
  type        = string
  default     = "photo3d-uploads"
}

variable "s3_models_bucket_name" {
  description = <<-EOT
    Bucket for generated 3D models (GLB files). Private, served via
    presigned URLs or CDN. These are the output of the GPU pipeline —
    the Shopify viewer loads them from here.

    NOTE: Consider putting Cloudflare in front for CDN + zero egress fees.
    GLB files are 1-20 MB each and egress costs add up on raw S3.
  EOT
  type        = string
  default     = "photo3d-models"
}

variable "dns_allow_overwrite" {
  description = "Let this apply replace existing Cloudflare records of the project's names that are not in its state. hatchkit sets it per run, after the operator agreed to the records it listed."
  type        = bool
  default     = false
}
