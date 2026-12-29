import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Store a SIGNED agreement PDF in the public `contracts` bucket with the
 * server's service-role credentials, and return its public URL, or null
 * if the upload failed.
 *
 * Every write under `signed/` goes through here: a coming migration
 * makes that folder server-only, so no signed-in user (a portal client
 * included) can plant a "signed agreement" under an envelope id for the
 * app to link to. Callers save `signed_pdf_url` only when this returns a
 * URL, so a failed upload never leaves a broken link on the stage.
 *
 * Server code only: it uses the service-role key.
 */
export async function storeSignedPdf(
  path: string,
  bytes: Uint8Array | Blob,
  { upsert }: { upsert: boolean },
): Promise<string | null> {
  if (!path.startsWith("signed/")) {
    throw new Error("storeSignedPdf only writes under signed/");
  }
  const admin = createAdminClient();
  const { error } = await admin.storage
    .from("contracts")
    .upload(path, bytes, { contentType: "application/pdf", upsert });
  if (error) {
    console.error("[signed-pdf] upload failed:", path, error.message);
    return null;
  }
  return admin.storage.from("contracts").getPublicUrl(path).data.publicUrl;
}
