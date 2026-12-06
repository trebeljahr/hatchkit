# Cloudflare's published IP ranges, as source CIDRs for a firewall rule.
#
# The list is not kept here. It is the snapshot `hatchkit host updates`
# compares with Cloudflare's live ranges
# (cli/src/templates/update-watch/update-watch-cloudflare.json), so the
# firewalls and the check that watches them read one file. When Cloudflare
# changes its ranges, that check reports it; update the snapshot, then run
# `terraform plan` in each stack that uses this module.
#
# In the repository the module reads that file where it is. The published CLI
# copies infra/ on its own, so its build puts a copy next to this file
# (cli/scripts/copy-templates.mjs); that copy is never committed.

locals {
  bundled  = "${path.module}/cloudflare-ips.json"
  pinned   = "${path.module}/../../../../cli/src/templates/update-watch/update-watch-cloudflare.json"
  snapshot = jsondecode(file(fileexists(local.bundled) ? local.bundled : local.pinned))
}
