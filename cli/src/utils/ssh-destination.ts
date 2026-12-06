/*
 * Shape checks for what hatchkit puts on an `ssh` command line.
 *
 * ssh reads any argument that starts with `-` as an option, wherever it
 * stands before the destination, and `-oProxyCommand=…` runs a local
 * command. The user, host and port of a Coolify server come from
 * Coolify's API, so a compromised Coolify (or a tampered run ledger)
 * could otherwise run a command on the operator's machine. Two guards,
 * both applied at every spawn:
 *
 *   · the parts are checked against the shapes below, and
 *   · `--` stands before the destination, so nothing after it is an
 *     option even if a check is ever loosened.
 */

/** A login name: letters, digits, `_`, `.`, `-`; never a leading `-`. */
const SSH_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
/** A DNS name or IPv4 address (also a bare ssh-config alias). */
const SSH_HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
/** An IPv6 address, optionally with a zone (`fe80::1%eth0`). */
const SSH_IPV6 = /^[0-9A-Fa-f:]{2,39}(%[A-Za-z0-9._-]{1,16})?$/;

export function isSshUser(value: unknown): value is string {
  return typeof value === "string" && SSH_USER.test(value);
}

export function isSshHost(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("..") &&
    (SSH_HOSTNAME.test(value) || (value.includes(":") && SSH_IPV6.test(value)))
  );
}

export function isSshPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Why `user@host:port` may not go on an ssh command line, or null. The
 *  text names the field, never echoes more than 40 characters of it. */
export function sshTargetProblem(target: {
  user: unknown;
  host: unknown;
  port: unknown;
}): string | null {
  const show = (v: unknown) => JSON.stringify(String(v).slice(0, 40));
  if (!isSshUser(target.user)) return `ssh user ${show(target.user)} is not a login name`;
  if (!isSshHost(target.host)) return `ssh host ${show(target.host)} is not a hostname or address`;
  if (!isSshPort(target.port)) return `ssh port ${show(target.port)} is not a port number`;
  return null;
}

/** A destination the operator typed (`--ssh <target>`): `host` or
 *  `user@host`. Throws on anything ssh could read as an option. */
export function assertSshDestination(destination: string): string {
  const at = destination.lastIndexOf("@");
  const user = at >= 0 ? destination.slice(0, at) : undefined;
  const host = at >= 0 ? destination.slice(at + 1) : destination;
  if ((user !== undefined && !isSshUser(user)) || !isSshHost(host)) {
    throw new Error(
      `${JSON.stringify(destination.slice(0, 60))} is not an ssh destination. Expected <host> or <user>@<host>.`,
    );
  }
  return destination;
}
