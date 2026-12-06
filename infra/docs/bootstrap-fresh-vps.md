# Fresh VPS bootstrap

## Starting size
- `2 vCPU / 4 GB RAM / 40-80 GB SSD`: good if Mongo/object storage/email stay managed.
- `4 vCPU / 8 GB RAM / 80-160 GB SSD`: better if you will self-host Mongo, build images on the same box, or add observability tooling.

## Provisioning flow
1. Create the server with Ubuntu 24.04 and your SSH key.
2. Feed `cloud-init/ubuntu-24.04-coolify.yaml` into server creation.
3. SSH in and confirm cloud-init finished: `cloud-init status`.
4. Run the Ansible hardening playbook (`make harden`). It installs ufw-docker, so ports Docker publishes later stay closed.
5. Install Coolify on the server.
6. Create Coolify's admin account through an SSH tunnel: `ssh -L 8000:localhost:8000 root@<ip>`, then `http://localhost:8000`. Port 8000 is never opened to the internet: a fresh Coolify makes the first person to register its admin.
7. Put the Coolify dashboard on HTTPS.
8. Run `make lockdown`. It checks from your machine that 8000 does not answer.
9. Add Tailscale, confirm SSH over the tailnet, then set `ssh_source_ips = []`.
10. Configure backups and notifications.

## Hetzner example
Use `scripts/create-hetzner-server.sh` after setting:
- `SSH_KEY_NAME`
- `FIREWALL`: the name of a Hetzner Cloud firewall that allows 22, 80 and 443 only. The script stops without one: Docker-published ports (Coolify's dashboard on 8000) bypass UFW, so the cloud firewall is what keeps them closed. Reach the dashboard for the first setup through `ssh -L 8000:localhost:8000 root@<ip>`.
- optional `NAME`, `TYPE`, `LOCATION`

## Public ports
- `22/tcp`: only from the addresses in `ssh_source_ips`. Close it (`[]`) once Tailscale-only admin is in place.
- `80/tcp` and `443/tcp`: web traffic. Cloudflare's ranges only when every hostname is proxied.

## Ports that stay closed
Coolify's own containers publish these. None of them needs to be public, not even during the first setup:
- `8000/tcp`: dashboard. Use the SSH tunnel above, or the tailnet.
- `6001/tcp`, `6002/tcp`: the dashboard's realtime connection. It only carries live updates; the setup works without it, and it works through the dashboard's HTTPS domain afterwards.

If you cannot tunnel, the Terraform stacks take `coolify_bootstrap_source_ips = ["<your-ip>/32"]` for port 8000. They refuse `0.0.0.0/0`.
