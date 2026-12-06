/*
 * Does a Coolify application belong to the repository being synced?
 *
 * `hatchkit sync` finds its applications through `.hatchkit.json`: a
 * recorded uuid, else the project name. That file is in the repository,
 * so on its own it would let one repository name another project's
 * application and have sync repoint its domains, push this repository's
 * environment into it and hand out its deploy-hook secret. Before sync
 * writes anything, each located application needs evidence that does
 * not come from the manifest:
 *
 *   repository  Coolify's own `git_repository` for the app is this
 *               repository's origin.
 *   ledger      the operator-side run ledger (outside the repository)
 *               recorded creating this uuid, in a run tied to this
 *               repository or this directory.
 *   trusted     the operator said so once, with `sync --trust-apps`;
 *               kept in hatchkit's own config, bound to this repository.
 *
 * A Docker Image app that was never given a repository (Coolify's
 * placeholder) and predates the ledger has none of the three; that is
 * what `--trust-apps` is for.
 */

import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LedgerStep } from "../utils/run-ledger.js";
import { COOLIFY_PLACEHOLDER_REPOSITORY, hookRepositoryOf } from "./coolify-deploy-hook.js";

export type OwnershipEvidence = "repository" | "ledger" | "trusted";

/** What a trust record is bound to: the origin's `owner/repo`, or the
 *  directory when the project has no origin. */
export function ownershipBinding(repoSlug: string | undefined, projectDir: string): string {
  if (repoSlug) return `repo:${repoSlug.toLowerCase()}`;
  let dir = resolve(projectDir);
  try {
    dir = realpathSync(dir);
  } catch {
    /* keep the resolved path */
  }
  return `dir:${dir}`;
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(resolve(p));
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/** Is this run ledger about the repository (or directory) hatchkit runs
 *  in? A ledger is found by the manifest's `name`, which the repository
 *  controls, so a step in it counts as evidence only when the ledger
 *  also recorded this repository or this directory: `create`'s GitHub
 *  repo or scaffold path, or the manifest `adopt` wrote. */
export function ledgerTiedTo(
  steps: readonly LedgerStep[],
  repoSlug: string | undefined,
  projectDir: string,
): boolean {
  const slug = repoSlug?.toLowerCase();
  return steps.some(
    (s) =>
      (s.kind === "github" && !!slug && s.repo.toLowerCase() === slug) ||
      (s.kind === "scaffold" && samePath(s.path, projectDir)) ||
      (s.kind === "manifest" && samePath(dirname(s.path), projectDir)),
  );
}

/** Pure. Null when nothing outside the manifest ties the app to the repo. */
export function appOwnershipEvidence(input: {
  uuid: string;
  /** `git_repository` as Coolify returns it. */
  appRepository: string | undefined;
  repoSlug: string | undefined;
  projectDir: string;
  ledgerSteps: readonly LedgerStep[];
  /** uuid → binding, from hatchkit's own config. */
  trusted: Readonly<Record<string, string>>;
}): OwnershipEvidence | null {
  const slug = input.repoSlug?.toLowerCase();
  const appRepo = hookRepositoryOf(input.appRepository)?.toLowerCase();
  if (slug && appRepo && appRepo !== COOLIFY_PLACEHOLDER_REPOSITORY && appRepo === slug) {
    return "repository";
  }
  const steps = input.ledgerSteps;
  if (
    steps.some((s) => s.kind === "coolifyApp" && s.uuid === input.uuid) &&
    ledgerTiedTo(steps, input.repoSlug, input.projectDir)
  ) {
    return "ledger";
  }
  if (input.trusted[input.uuid] === ownershipBinding(input.repoSlug, input.projectDir)) {
    return "trusted";
  }
  return null;
}

/** The refusal sync prints for apps without evidence. */
export function foreignAppMessage(
  apps: ReadonlyArray<{ name: string; uuid: string; repository?: string }>,
  repoSlug: string | undefined,
): string {
  const lines = apps.map(
    (a) =>
      `    ${a.name} (${a.uuid}): Coolify has it on ${hookRepositoryOf(a.repository) ?? "no repository"}`,
  );
  return [
    `.hatchkit.json points at ${apps.length === 1 ? "a Coolify application" : "Coolify applications"} that nothing outside that file ties to ${repoSlug ?? "this directory"}:`,
    ...lines,
    "  Nothing was changed. If these are this project's applications, run `hatchkit sync --trust-apps` once; hatchkit remembers it for this repository.",
    "  If they are not, fix `name` / `coolifyApps` in .hatchkit.json.",
  ].join("\n");
}
