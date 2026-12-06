"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";

import { useSession } from "@/lib/auth-client";
import {
  type DeviceAuthError,
  type DeviceRequest,
  approveDeviceCode,
  denyDeviceCode,
  reviewDeviceCode,
} from "@/lib/device-approve";

/**
 * The browser half of the device-authorization flow.
 *
 * A client that cannot take a password — the browser extension's "Sign
 * in with the web app", a CLI, a TV-style app — shows a short code; the
 * person approves it HERE, already signed in, in a real browser, and
 * the waiting client then fetches a session of its own.
 *
 * Approving hands that client a long-lived session for THIS account. A
 * link to this page with `?user_code=` in it can be sent by anybody, and
 * the code in it may be one their own device is waiting on. So the page
 * never approves in one step:
 *
 *   1. The code is looked up first. That shows which client asked.
 *   2. The person sees the code, the client and the account, with a
 *      warning, and has to tick a box before Approve is enabled.
 *   3. Deny is always there, and tells the waiting client "no".
 *
 * A code that came in the link is marked as such: the person did not type
 * it, so the page asks them to compare it with the one their app shows.
 *
 * `useSearchParams` needs a Suspense boundary to keep the page statically
 * exportable.
 *
 * Note what this page is NOT: it is not the only way a client is
 * paired. A client that can reach this browser directly may have its
 * code approved without this page rendering at all — the browser
 * extension does exactly that over its bridge, in
 * `components/ExtensionBridge.tsx`, which is present only in a project
 * that ships the extension.
 */

type Step = "enter" | "review" | "approved" | "denied";

const failure = (
  result: { stage: "network" } | { stage: "claim" | "decide"; error: DeviceAuthError },
  fallback: string,
): string =>
  result.stage === "network"
    ? "Could not reach the server."
    : (result.error.error_description ?? result.error.message ?? fallback);

function DeviceApproval(): React.JSX.Element {
  const params = useSearchParams();
  const { data: session, isPending } = useSession();
  const linkedCode = params.get("user_code") ?? "";
  const [code, setCode] = React.useState(linkedCode);
  const [step, setStep] = React.useState<Step>("enter");
  const [request, setRequest] = React.useState<DeviceRequest | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);
  const [working, setWorking] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);

  const fromLink = linkedCode !== "" && code.trim() === linkedCode.trim();

  const review = async (): Promise<void> => {
    setWorking(true);
    setMessage(null);
    const result = await reviewDeviceCode(code.trim());
    setWorking(false);
    if (!result.ok) {
      setMessage(failure(result, "That code was not found. It may have expired."));
      return;
    }
    if (result.request.status !== "pending") {
      setMessage("That code has already been used.");
      return;
    }
    setRequest(result.request);
    setConfirmed(false);
    setStep("review");
  };

  const decide = async (decision: "approve" | "deny"): Promise<void> => {
    // The box guards Approve here too, not only through `disabled`.
    if (decision === "approve" && !confirmed) return;
    setWorking(true);
    setMessage(null);
    const result =
      decision === "approve"
        ? await approveDeviceCode(code.trim())
        : await denyDeviceCode(code.trim());
    setWorking(false);
    if (result.ok) {
      setStep(decision === "approve" ? "approved" : "denied");
      return;
    }
    setMessage(failure(result, "That code could not be processed. It may have expired."));
  };

  if (isPending) return <p>Checking your session…</p>;
  if (!session?.user) {
    return <p>Sign in first, then open this page again to approve the code.</p>;
  }
  if (step === "approved") {
    return <p>Approved. You can close this tab — the app you started signs itself in.</p>;
  }
  if (step === "denied") {
    return <p data-testid="device-denied">Denied. Nothing was signed in. You can close this tab.</p>;
  }

  if (step === "review" && request) {
    return (
      <section data-testid="device-review">
        <p role="alert" data-testid="device-warning">
          Approving signs another app in to your account and keeps it signed in. Approve only
          if you started this yourself, just now, on a device you control. If somebody sent you
          a link or a code, deny it.
        </p>
        <dl>
          <dt>Code</dt>
          <dd>
            <code data-testid="device-code">{code.trim()}</code>
            {fromLink && " — this code came in the link. Check that your app shows the same one."}
          </dd>
          <dt>App asking</dt>
          <dd>
            <code data-testid="device-client">{request.clientId ?? "unknown app"}</code>
          </dd>
          {request.scope && (
            <>
              <dt>Access asked for</dt>
              <dd>
                <code>{request.scope}</code>
              </dd>
            </>
          )}
          <dt>Your account</dt>
          <dd data-testid="device-account">{session.user.email}</dd>
        </dl>
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            data-testid="device-confirm"
            onChange={(event) => setConfirmed(event.target.checked)}
          />{" "}
          I started this sign-in myself and the code matches the one my app shows.
        </label>
        <div>
          <button
            type="button"
            data-testid="device-deny"
            disabled={working}
            onClick={() => void decide("deny")}
          >
            Deny
          </button>{" "}
          <button
            type="button"
            data-testid="device-approve"
            disabled={working || !confirmed}
            onClick={() => void decide("approve")}
          >
            {working ? "Working…" : "Approve"}
          </button>
        </div>
        {message !== null && <p role="alert">{message}</p>}
      </section>
    );
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void review();
      }}
    >
      <label htmlFor="user_code">Device code</label>
      <input
        id="user_code"
        name="user_code"
        value={code}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setCode(event.target.value)}
      />
      {/* Looks the code up. Nothing is approved by this button. */}
      <button type="submit" data-testid="device-review-button" disabled={working || code.trim() === ""}>
        {working ? "Checking…" : "Continue"}
      </button>
      {message !== null && <p role="alert">{message}</p>}
    </form>
  );
}

export default function DevicePage(): React.JSX.Element {
  return (
    <main>
      <h1>Approve a device</h1>
      <React.Suspense fallback={null}>
        <DeviceApproval />
      </React.Suspense>
    </main>
  );
}
