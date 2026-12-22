/**
 * `npm run push:keys`: print a NEW VAPID key pair for the owner to paste into Vercel (family project, Production +
 * Preview), then redeploy. It never reads any existing value (.env files, Vercel). Run it on your own computer only;
 * the private key must go straight into Vercel's "Sensitive" env var and nowhere else (not chat, not email, not git).
 *
 * Changing the keys later means every phone must turn reminders on again (their subscriptions are tied to the old
 * public key: the push service refuses our new signature for them, and the device is removed after a few failures).
 */
import { generateVapidKeys } from "../src/vapid.ts";

const { publicKey, privateKey } = generateVapidKeys();
console.log("New web push (VAPID) keys. Paste into Vercel → family project → Settings → Environment Variables:");
console.log("");
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log("VAPID_SUBJECT=mailto:<the program's support email address>");
console.log("");
console.log("Mark VAPID_PRIVATE_KEY as Sensitive. Never share it. Then redeploy the family app.");
