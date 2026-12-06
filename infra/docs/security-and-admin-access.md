# Security and admin access

## Recommended admin model
- Tailscale for routine admin traffic.
- Key-only SSH.
- `PermitRootLogin prohibit-password` or a non-root admin user.
- Hetzner Cloud Firewall for network policy.

## Public exposure
Public:
- 80/tcp and 443/tcp. From Cloudflare's ranges only when every hostname is proxied (the stacks' default with proxied DNS).
- 22/tcp, from the addresses you name in `ssh_source_ips`. Nobody (`[]`) once SSH over Tailscale works.

Never public:
- 8000/tcp (Coolify's dashboard). A fresh Coolify makes the first person to register its admin. Do the first setup through `ssh -L 8000:localhost:8000 root@<ip>` or over the tailnet.
- 6001/tcp, 6002/tcp (the dashboard's realtime connection).

Two layers keep these closed, and you want both:
- The Hetzner Cloud firewall the stacks create. It has no rule for 8000 unless you set `coolify_bootstrap_source_ips`.
- ufw-docker on the host (`ufw_docker_mitigation: true`, the `ufw` role's default). Docker publishes container ports through its own forwarding rules, so `ufw deny 8000` alone does nothing.

## Locking yourself out
`ssh_source_ips` decides who can open an SSH session from the internet. After an apply with a list that leaves out the address you connect from, new sessions fail. Before you narrow it:
- Confirm a second way in: SSH over Tailscale (`ssh root@<tailscale-name>`), or the Hetzner web console.
- Read the firewall rule change in `terraform plan`.
- The tailnet does not come in through port 22's rule. `[]` is the right value once Tailscale works.

A wrong value is fixed from outside the server: correct the tfvars and apply again, or edit the firewall in the Hetzner console.

## Upgrading a stack made before 2026-12
The defaults changed. Nothing changes on a server until you run `terraform apply` or `make harden` again. This is what the next run shows.

| Change | Next `terraform plan` on an older stack | To keep the old behaviour |
|---|---|---|
| `ssh_source_ips` has no default (all three server stacks) | Stops: "No value for required variable". Nothing is changed. | `ssh_source_ips = ["0.0.0.0/0", "::/0"]` gives a plan with no SSH change. Better: your own address, or `[]` with Tailscale. |
| Port 8000 closed by default (`node-realtime`, `gpu-inference`) | Removes the 8000 rule, if `coolify_bootstrapped` was still false. | None for the whole internet. `coolify_bootstrap_source_ips = ["<your-ip>/32"]` keeps it open for you. |
| 80/443 from Cloudflare only when DNS is proxied (`node-realtime`, `gpu-inference`) | Narrows the 80 and 443 rules to Cloudflare's ranges, if `dns_provider = "cloudflare"` and `cloudflare_proxied = true`. A hostname on that server that is not proxied stops answering. | `http_source_ips = ["0.0.0.0/0", "::/0"]` |
| `hardened-vps`: `http_source_ips` defaults to null, new `cloudflare_proxied` | No change. | Nothing to do. |
| `ufw_docker_mitigation: true` by default (Ansible `ufw` role) | On the next `make harden`, if your inventory does not set it: ufw-docker is installed and every Docker-published port except container ports 80/443 stops answering from outside. sshd is not affected. A host with its own rules in `DOCKER-USER` is left alone: the role stops and names `ufw_docker_replace_existing_rules`. | `ufw_docker_mitigation: false` in group_vars, or list the ports in `ufw_docker_allowed_ports`. |

`hatchkit regen-infra` writes the firewall lines you set back into the tfvars file. For a file with no `ssh_source_ips` line it writes the old value (everyone), so regenerating never closes port 22.

## Practical hardening checklist
- Cloud firewall in place.
- Port 8000 never public; `make lockdown` confirms it from outside.
- Tailscale installed.
- SSH passwords disabled.
- Fail2ban enabled.
- Unattended upgrades enabled.
- Backups stored off the box.
- Separate secrets per app, DB, bucket, and email provider.

## Isolation expectations
Containers help, but they are not VMs.
If one app is compromised, assume its container, env vars, and mounted data are exposed.
Do not share DB users, bucket credentials, or Docker networks across unrelated apps unless needed.
