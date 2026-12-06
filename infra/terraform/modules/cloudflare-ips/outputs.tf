output "cidrs" {
  description = "Cloudflare's IPv4 and IPv6 ranges."
  value       = concat(tolist(local.snapshot.ipv4), tolist(local.snapshot.ipv6))
}

output "fetched" {
  description = "Date the snapshot was read from https://api.cloudflare.com/client/v4/ips."
  value       = local.snapshot.fetched
}
