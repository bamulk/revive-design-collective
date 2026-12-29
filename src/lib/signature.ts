// Thin wrapper over https://signatureapi.com
//
// Docs: POST https://api.signatureapi.com/v1/envelopes with X-API-Key header.
// An envelope is one or more documents + recipients + placement markers for
// signature fields. The API fetches the `url` we pass, renders it, emails the
// recipient a signing link, and calls our webhook as status changes.

const BASE_URL = "https://api.signatureapi.com/v1";

/** Longest a SignatureAPI call may take before it is given up on. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Longer for calls that move a document (creating an envelope, where
 *  SignatureAPI fetches our PDF, and downloading the signed PDF). */
const TRANSFER_TIMEOUT_MS = 30_000;

/**
 * fetch with a time limit. A call that runs out of time throws an error
 * that says so in plain words, instead of hanging the server action
 * until the platform kills it.
 */
async function timedFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  what: string,
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(
        `SignatureAPI did not answer within ${Math.round(timeoutMs / 1000)} seconds (${what}). Nothing was changed here; try again in a minute.`,
      );
    }
    throw e;
  }
}

/** How tall (and wide: they are square) an initials box is. SignatureAPI
 *  accepts 20 to 60. */
const INITIALS_HEIGHT_PT = 24;

export function isSignatureConfigured(): boolean {
  return !!process.env.SIGNATURE_API_KEY;
}

type FieldPosition = {
  page: number;
  top: number;
  left: number;
};

type CreateEnvelopeInput = {
  title: string;
  /** Publicly-fetchable URL of the PDF to sign. */
  documentUrl: string;
  recipient: {
    name: string;
    email: string;
  };
  /**
   * Co-signers, each with their own signature and initials places.
   * Every signer must complete for the envelope to finalize; each is a
   * separate recipient (`cosigner_1`, `cosigner_2`, …) with their own
   * signing link.
   */
  coSigners?: {
    name: string;
    email: string;
    signature: FieldPosition;
    initials: FieldPosition;
  }[];
  /**
   * The `key` of the signature field. Used internally by SignatureAPI;
   * doesn't need to appear in the PDF when we supply a fixed position.
   */
  signaturePlaceKey?: string;
  /**
   * Fixed position on the document, in PDF points. `page` is 1-indexed;
   * `top` is measured from the TOP edge of the page (not the bottom).
   * Documented at
   * https://signatureapi.com/docs/api/resources/places/positioning
   * When omitted, SignatureAPI expects an inline `[[place_key]]` marker
   * in the PDF text.
   */
  position?: {
    page: number;
    top: number;
    left: number;
  };
  /** Fixed position for a REQUIRED initials place (client) — used for
   *  the contract's Additional Fees acknowledgement. */
  initialsPosition?: {
    page: number;
    top: number;
    left: number;
  };
};

export type EnvelopeResponse = {
  id: string;
  status?: string;
  [k: string]: unknown;
};

export async function createEnvelope(
  input: CreateEnvelopeInput
): Promise<EnvelopeResponse> {
  const apiKey = process.env.SIGNATURE_API_KEY;
  if (!apiKey) throw new Error("SIGNATURE_API_KEY not configured");

  const placeKey = input.signaturePlaceKey || "client_signature";
  const coSigners = input.coSigners ?? [];
  const coKey = (i: number) => `cosigner_${i + 1}`;

  const places: Array<Record<string, unknown>> = [
    { key: placeKey, type: "signature", recipient_key: "client" },
  ];
  coSigners.forEach((_, i) => {
    places.push({
      key: `${coKey(i)}_signature`,
      type: "signature",
      recipient_key: coKey(i),
    });
  });

  const fixedPositions: Array<Record<string, unknown>> = [];
  if (input.position) {
    fixedPositions.push({
      place_key: placeKey,
      page: input.position.page,
      top: input.position.top,
      left: input.position.left,
    });
  }
  coSigners.forEach((s, i) => {
    fixedPositions.push({
      place_key: `${coKey(i)}_signature`,
      page: s.signature.page,
      top: s.signature.top,
      left: s.signature.left,
    });
  });

  // Initials places (Additional Fees acknowledgement). Every place on
  // an envelope must be completed by its recipient, so these are
  // effectively required initials.
  //
  // The size goes on the place: a fixed position only takes page, top and
  // left. SignatureAPI anchors the BOTTOM-LEFT corner at `top` and draws
  // the box upward, always square, so its default 60pt box would paint over
  // the fee clause the initials acknowledge (and, with three or more
  // signers, the row above). contract-pdf.ts leaves room for this height
  // above the initials line.
  if (input.initialsPosition) {
    places.push({
      key: "client_initials",
      type: "initials",
      recipient_key: "client",
      height: INITIALS_HEIGHT_PT,
    });
    fixedPositions.push({
      place_key: "client_initials",
      page: input.initialsPosition.page,
      top: input.initialsPosition.top,
      left: input.initialsPosition.left,
    });
  }
  coSigners.forEach((s, i) => {
    places.push({
      key: `${coKey(i)}_initials`,
      type: "initials",
      recipient_key: coKey(i),
      height: INITIALS_HEIGHT_PT,
    });
    fixedPositions.push({
      place_key: `${coKey(i)}_initials`,
      page: s.initials.page,
      top: s.initials.top,
      left: s.initials.left,
    });
  });

  const document: Record<string, unknown> = {
    format: "pdf",
    url: input.documentUrl,
    places,
    ...(fixedPositions.length > 0 ? { fixed_positions: fixedPositions } : {}),
  };

  const recipients: Array<Record<string, unknown>> = [
    {
      type: "signer",
      key: "client",
      name: input.recipient.name,
      email: input.recipient.email,
    },
  ];
  coSigners.forEach((s, i) => {
    recipients.push({
      type: "signer",
      key: coKey(i),
      name: s.name,
      email: s.email,
    });
  });

  const body: Record<string, unknown> = {
    title: input.title,
    documents: [document],
    recipients,
    // Multi-signer envelopes default to "sequential" routing — each
    // signer doesn't get their email until the one before signs. Every
    // signer should be notified at once and sign in any order.
    ...(recipients.length > 1 ? { routing: "parallel" } : {}),
  };

  const res = await timedFetch(
    `${BASE_URL}/envelopes`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": apiKey,
      },
      body: JSON.stringify(body),
    },
    TRANSFER_TIMEOUT_MS,
    "sending the agreement",
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SignatureAPI ${res.status}: ${text}`);
  }

  return (await res.json()) as EnvelopeResponse;
}

/**
 * Re-delivers the signing-request email for an existing recipient
 * without creating a new envelope. Rate-limited by SignatureAPI; the
 * response includes `can_resend_at` showing when another attempt is
 * allowed. Throws with the API's error message on failure (including
 * rate-limit responses) so the caller can surface it to the user.
 */
export async function resendRecipient(recipientId: string): Promise<void> {
  const apiKey = process.env.SIGNATURE_API_KEY;
  if (!apiKey) throw new Error("SIGNATURE_API_KEY not configured");

  const res = await timedFetch(
    `${BASE_URL}/recipients/${recipientId}/resend`,
    { method: "POST", headers: { "X-API-Key": apiKey } },
    REQUEST_TIMEOUT_MS,
    "resending the signing email",
  );
  if (!res.ok) {
    throw new Error(`SignatureAPI resend ${res.status}: ${await res.text()}`);
  }
}

export async function getEnvelope(envelopeId: string): Promise<EnvelopeResponse> {
  const apiKey = process.env.SIGNATURE_API_KEY;
  if (!apiKey) throw new Error("SIGNATURE_API_KEY not configured");

  const res = await timedFetch(
    `${BASE_URL}/envelopes/${envelopeId}`,
    { headers: { "X-API-Key": apiKey } },
    REQUEST_TIMEOUT_MS,
    "reading the agreement's status",
  );
  if (!res.ok) {
    throw new Error(`SignatureAPI GET ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as EnvelopeResponse;
}

/**
 * How a cancel ended:
 *   - "canceled": SignatureAPI cancelled the envelope.
 *   - "not_open": SignatureAPI answered 404 or 409: the envelope is not
 *     in progress (already signed, cancelled, failed or unknown), so
 *     nobody can sign it anyway. Harmless.
 *   - "failed":   any other answer, no answer, or not configured. The
 *     envelope may still be signable.
 */
export type CancelEnvelopeResult = "canceled" | "not_open" | "failed";

/**
 * Cancels an envelope so its recipients can no longer sign it from the
 * emails they already hold. SignatureAPI only cancels an envelope that
 * is in progress; a cancelled envelope cannot be reopened. `reason` is
 * kept in SignatureAPI's records (at most 2000 characters) and is not
 * shown to recipients.
 *
 * Never throws: it always follows something that already succeeded.
 * Only the status code is logged, never the body (it can carry the
 * recipients' names and emails).
 */
export async function cancelEnvelope(
  envelopeId: string,
  reason?: string
): Promise<CancelEnvelopeResult> {
  const apiKey = process.env.SIGNATURE_API_KEY;
  if (!apiKey) {
    console.warn("cancelEnvelope: SIGNATURE_API_KEY not configured");
    return "failed";
  }
  try {
    const res = await timedFetch(
      `${BASE_URL}/envelopes/${envelopeId}/cancel`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": apiKey,
        },
        body: JSON.stringify(reason ? { reason: reason.slice(0, 2000) } : {}),
      },
      REQUEST_TIMEOUT_MS,
      "cancelling the earlier agreement",
    );
    if (res.ok) return "canceled";
    if (res.status === 404 || res.status === 409) {
      console.log("cancelEnvelope: not in progress", envelopeId, res.status);
      return "not_open";
    }
    console.warn("cancelEnvelope: refused", envelopeId, res.status);
    return "failed";
  } catch (e) {
    console.warn(
      "cancelEnvelope: request failed",
      envelopeId,
      (e as Error)?.message || "unknown error"
    );
    return "failed";
  }
}

/**
 * Download the signed deliverable PDF for a completed envelope.
 *
 * SignatureAPI splits this into three calls:
 *   1. GET /v1/envelopes/{envelope_id}/deliverables   → list of deliverables
 *   2. Each deliverable has a `url` once `status === "generated"`. If not
 *      present in the list payload, fetch the full deliverable object via
 *      GET /v1/deliverables/{id}.
 *   3. GET that url            → the actual PDF bytes (presigned, no auth)
 *
 * Returns null if no generated deliverable exists yet (e.g. envelope is
 * still being finalized after signing). Callers should re-attempt later.
 */
export async function downloadSignedPdf(
  envelopeId: string
): Promise<Uint8Array | null> {
  const apiKey = process.env.SIGNATURE_API_KEY;
  if (!apiKey) throw new Error("SIGNATURE_API_KEY not configured");

  // 1. List deliverables for this envelope.
  const listRes = await timedFetch(
    `${BASE_URL}/envelopes/${envelopeId}/deliverables`,
    { headers: { "X-API-Key": apiKey } },
    REQUEST_TIMEOUT_MS,
    "listing the signed PDF",
  );
  if (!listRes.ok) {
    console.warn(
      "downloadSignedPdf: list deliverables",
      listRes.status,
      await listRes.text()
    );
    return null;
  }
  const list = (await listRes.json()) as {
    data?: { id?: string; status?: string; url?: string | null }[];
  };
  const deliverables = list.data ?? [];
  if (deliverables.length === 0) return null;

  // Prefer one that's already generated, otherwise take whatever's first
  // and we'll re-resolve via GET.
  const candidate =
    deliverables.find((d) => d.status === "generated" && d.url) ||
    deliverables.find((d) => d.id);
  if (!candidate?.id) return null;

  // 2. Resolve the download URL.
  let downloadUrl: string | null = candidate.url ?? null;
  if (!downloadUrl) {
    const detRes = await timedFetch(
      `${BASE_URL}/deliverables/${candidate.id}`,
      { headers: { "X-API-Key": apiKey } },
      REQUEST_TIMEOUT_MS,
      "finding the signed PDF",
    );
    if (!detRes.ok) return null;
    const det = (await detRes.json()) as { url?: string | null };
    downloadUrl = det.url ?? null;
  }
  if (!downloadUrl) return null;

  // 3. Fetch the actual PDF bytes from the (usually pre-signed) URL.
  const pdfRes = await timedFetch(
    downloadUrl,
    {},
    TRANSFER_TIMEOUT_MS,
    "downloading the signed PDF",
  );
  if (!pdfRes.ok) {
    console.warn(
      "downloadSignedPdf: PDF fetch",
      pdfRes.status,
      pdfRes.headers.get("content-type")
    );
    return null;
  }
  return new Uint8Array(await pdfRes.arrayBuffer());
}
