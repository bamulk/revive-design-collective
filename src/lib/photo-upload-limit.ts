/**
 * Largest photo sent through the upload server action. Vercel refuses a
 * request body over 4.5 MB before our code runs (the reply is not the
 * action's answer, so it looks like a network failure), and the form
 * adds a little on top of the file. Photos are compressed in the browser
 * first (≤1920 px JPEG, usually well under 1 MB), so only a photo the
 * browser could not compress gets near this.
 */
export const MAX_PHOTO_UPLOAD_BYTES = 4 * 1024 * 1024;
