# variables.tf — All inputs for the node-realtime stack.
#
# HOW VARIABLES WORK:
# Each `variable` block declares a named input. You provide values in a
# terraform.tfvars file (or via -var flags). If a variable has a `default`,
# it's optional. If it doesn't, Terraform will prompt you or error out.
#
# GOTCHA: Never put secrets directly in .tf files or commit .tfvars files
# with real credentials. Use environment variables (TF_VAR_xxx) or a
# secrets manager for production. We'll use TF_VAR_ for provider creds
# and .tfvars only for non-secret config.

# ---------------------------------------------------------------------------
# Hetzner Cloud
# ---------------------------------------------------------------------------

variable "hcloud_token" {
  description = "Hetzner Cloud API token. Best set via TF_VAR_hcloud_token env var."
  type        = string
  sensitive   = true
  # `sensitive = true` means Terraform will redact this value from CLI output
  # and plan files. It does NOT encrypt it in state — more on that below.
}

variable "server_name" {
  description = "Name for the Hetzner server (e.g. 'myapp-prod')."
  type        = string
  default     = "coolify-vps"
}

variable "server_type" {
  description = "Hetzner server type. cpx21 = 3 vCPU / 4 GB, cpx31 = 4 vCPU / 8 GB."
  type        = string
  default     = "cpx21"
  # cpx = AMD EPYC shared vCPU. Good price/performance for small SaaS.
  # See https://www.hetzner.com/cloud for current types and pricing.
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

    "inwx"       — records are created in INWX's nameservers (needs
                   inwx_username + inwx_password).
    "cloudflare" — records are created in an existing Cloudflare zone
                   (needs cloudflare_api_token; the zone must already
                   exist — create it via the CF dashboard or the
                   cf-import.sh script).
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
# any resource uses it, so the credentials must be valid for the stack to
# even plan. In the typical "INWX registrar + Cloudflare DNS" flow, the
# user has INWX creds anyway, and devops-cli uses them post-apply to
# auto-update NS delegation at the registrar.

variable "inwx_username" {
  description = "INWX account username. Required regardless of dns_provider — see variables.tf comment. Best set via TF_VAR_inwx_username env var."
  type        = string
  sensitive   = true
  default     = ""
}

variable "inwx_password" {
  description = "INWX account password. Required regardless of dns_provider — see variables.tf comment. Best set via TF_VAR_inwx_password env var."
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
  description = "If true, A/AAAA records are orange-cloud (proxied through Cloudflare). Ignored when dns_provider = 'inwx'."
  type        = bool
  default     = true
}

variable "domain" {
  description = "Base domain managed in INWX (e.g. 'example.com')."
  type        = string
}

variable "subdomains" {
  description = <<-EOT
    Map of subdomain names to their purpose. Each gets an A record (and AAAA
    if server has IPv6) pointing to the Hetzner server.

    Example for myapp.example.com with API subdomain:
      subdomains = {
        "myapp"     = "Frontend + API paths"
        "api.myapp" = "Dedicated API subdomain"
        "admin"     = "Coolify dashboard"
      }

    This creates myapp.example.com, api.myapp.example.com, admin.example.com
    all pointing to your server IP.

    IMPORTANT: `hatchkit create` auto-derives api.<app-domain> from the
    project's domain. Make sure both the base subdomain AND the api.*
    subdomain are listed here, or DNS won't resolve and TLS cert
    issuance will fail.
  EOT
  type        = map(string)
  default = {
    "app"     = "Frontend + API paths"
    "api.app" = "Dedicated API subdomain"
  }
}

variable "dns_ttl" {
  description = "TTL for DNS records in seconds. 3600 = 1 hour. Lower during testing, raise for production."
  type        = number
  default     = 3600
  # GOTCHA: If you set this to 300 (5 min) during setup for fast propagation,
  # remember to raise it to 3600+ for production. Low TTLs cause more DNS
  # lookups and can slow down page loads marginally.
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
# Hetzner Object Storage (S3)
# ---------------------------------------------------------------------------

# HOW HETZNER OBJECT STORAGE CREDENTIALS WORK:
#
# Unlike the Hetzner Cloud API token (which you generate via API), Object
# Storage S3 credentials must be created in the Hetzner Cloud console:
#   Console → your project → Object Storage → Manage credentials
#
# You get an access_key and secret_key pair — these are standard S3 creds,
# NOT the same as your Hetzner Cloud API token. One credential pair can
# access ALL buckets in your project.
#
# There is no Hetzner API to generate these programmatically (as of 2025).
# So you create them once in the console, then pass them here.

variable "s3_enabled" {
  description = "Whether to create an S3 bucket on Hetzner Object Storage."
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
  description = <<-EOT
    Hetzner Object Storage location. This determines the S3 endpoint URL.
    Must match one of Hetzner's available Object Storage locations:
      fsn1 = Falkenstein
      nbg1 = Nuremberg
      hel1 = Helsinki

    TIP: Use the same location as your server for lowest latency.
    The endpoint becomes: https://<location>.your-objectstorage.com
  EOT
  type        = string
  default     = "nbg1"
}

variable "s3_bucket_name" {
  description = <<-EOT
    Name for the S3 bucket. Must be globally unique across all Hetzner Object
    Storage users (just like AWS S3). Use a prefix like your project name.
    Example: "myapp-assets-prod"

    GOTCHA: Bucket names must be 3-63 characters, lowercase, no underscores.
    Hyphens are fine. Think of it like a subdomain — because internally it
    becomes part of a URL.
  EOT
  type        = string
  default     = "myapp-assets"
}

variable "s3_bucket_acl" {
  description = <<-EOT
    Bucket access control. Options:
      "private"     = only accessible with credentials (default, most secure)
      "public-read" = anyone can read objects if they know the URL

    For app assets served to browsers, you typically want "private" and serve
    through your app (which adds auth) or through a CDN with a signed URL.
    Use "public-read" only for truly public assets (marketing images, etc.).
  EOT
  type        = string
  default     = "private"
}

variable "dns_allow_overwrite" {
  description = "Let this apply replace existing Cloudflare records of the project's names that are not in its state. hatchkit sets it per run, after the operator agreed to the records it listed."
  type        = bool
  default     = false
}
