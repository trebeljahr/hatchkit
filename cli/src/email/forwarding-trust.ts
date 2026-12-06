/*
 * Which forwarding destinations may a repository's manifest name?
 *
 * `integrations.email.destinationEmail` and `.addressDestinations` sit
 * in `.hatchkit.json`, a file in the repository. `migrate-domain`
 * recreates mail forwarding on the new domain from them, with a
 * catch-all by default, so a manifest alone could send a domain's
 * inbound mail to an address the operator never chose. A destination
 * taken from the manifest is used without a question only when
 * something outside the manifest names it too:
 *
 *   default   it is the operator's saved default forwarding address.
 *   flag      the operator named it with `--forward-to <address>`.
 *   trusted   the operator confirmed it for this repository before
 *             (hatchkit's own config).
 *
 * Any other address is shown and confirmed at a terminal; without one
 * the step stops.
 */

const norm = (email: string): string => email.trim().toLowerCase();

export const forwardTrustKey = (binding: string, email: string): string =>
  `${binding} ${norm(email)}`;

/** Pure. The manifest's destinations nothing outside the manifest names,
 *  lower-cased, each once, in the order given. */
export function unconfirmedForwardingDestinations(input: {
  /** Every destination the manifest names. */
  manifestDestinations: ReadonlyArray<string | undefined>;
  operatorDefault: string | null | undefined;
  /** `--forward-to` values. */
  accepted: readonly string[];
  /** This repository's binding. */
  binding: string;
  /** `<binding> <address>` → binding, from hatchkit's own config. */
  trusted: Readonly<Record<string, string>>;
}): string[] {
  const ok = new Set(input.accepted.map(norm));
  if (input.operatorDefault) ok.add(norm(input.operatorDefault));
  const out: string[] = [];
  for (const raw of input.manifestDestinations) {
    if (!raw) continue;
    const email = norm(raw);
    if (ok.has(email) || out.includes(email)) continue;
    if (input.trusted[forwardTrustKey(input.binding, email)] === input.binding) continue;
    out.push(email);
  }
  return out;
}
