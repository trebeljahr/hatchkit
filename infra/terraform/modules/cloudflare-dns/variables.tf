variable "domain" {
  description = "Base domain (e.g. 'example.com'). Must already exist as a zone in Cloudflare."
  type        = string
}

variable "subdomains" {
  description = "Map of subdomain names to descriptions. Each gets A (and AAAA if ipv6 set) records. Use '@' for the zone apex."
  type        = map(string)
}

variable "ipv4" {
  description = "IPv4 address to point records at."
  type        = string
}

variable "ipv6" {
  description = "IPv6 address for AAAA records. Leave empty to skip AAAA."
  type        = string
  default     = ""
}

variable "ttl" {
  description = "TTL in seconds. Ignored when proxied = true (Cloudflare forces TTL=Auto on proxied records)."
  type        = number
  default     = 3600
}

variable "proxied" {
  description = "If true, records are orange-cloud (proxied through Cloudflare's CDN/WAF). If false, gray-cloud (DNS only)."
  type        = bool
  default     = true
}

variable "allow_overwrite" {
  description = "If true, creating a record replaces an existing record of the same name and type that is not in this state. Off by default: Terraform cannot tell whose record that is."
  type        = bool
  default     = false
}
